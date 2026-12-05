//! Local certificate signatures from a PKCS #12 identity.
//!
//! Signatures follow the PAdES baseline B-B profile (`ETSI.CAdES.detached`) and are appended as
//! an incremental update, so earlier revisions and signatures stay byte-for-byte intact. The
//! signature has no visible appearance, and timestamps, revocation data and trust evaluation are
//! out of scope. Scope and limits are recorded in ADR 0009.

use super::content::deref;
use super::load;
use cms::builder::SignerInfoBuilder;
use cms::cert::{CertificateChoices, IssuerAndSerialNumber};
use cms::content_info::{CmsVersion, ContentInfo};
use cms::signed_data::{
    CertificateSet, DigestAlgorithmIdentifiers, EncapsulatedContentInfo, SignedData,
    SignerIdentifier, SignerInfos,
};
use const_oid::db::{rfc5280, rfc5911, rfc5912};
use const_oid::ObjectIdentifier;
use der::asn1::{OctetString, SetOfVec};
use der::{Any, Decode, Encode, Sequence};
use lopdf::{dictionary, Dictionary, Document, IncrementalDocument, Object, StringFormat};
use p12_keystore::KeyStore;
use rsa::pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePublicKey, PrivateKeyInfo};
use rsa::signature::Verifier;
use rsa::traits::PublicKeyParts;
use serde::{Deserialize, Serialize};
// CMS and RSA use sha2 0.10; P-256 hashes with its own SHA-256 implementation.
use rsa::sha2::{Digest, Sha256, Sha384, Sha512};
use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};
use x509_cert::attr::Attribute;
use x509_cert::builder::Builder;
use x509_cert::ext::pkix::{KeyUsage, KeyUsages};
use x509_cert::spki::AlgorithmIdentifierOwned;
use x509_cert::Certificate;

mod appearance;
mod inspect;
mod locks;
pub use appearance::{Corner, SignatureAppearance};
pub use inspect::{
    details as certificate_details, fingerprint, parse_certificate, parse_certificate_list,
    CertificateDetails, RevisionChange, TrustList, TrustStatus, MAX_CERTIFICATE_BYTES,
    MAX_LIST_BYTES,
};

/// Largest accepted PKCS #12 file.
pub const MAX_IDENTITY_BYTES: usize = 1024 * 1024;
const MIN_RSA_BITS: usize = 2048;
/// Fixed-width stand-in for byte offsets until the final file layout is known.
const BYTE_RANGE_PLACEHOLDER: i64 = 9_999_999_999;
/// Bytes reserved for the signature value beyond the certificates it embeds.
const SIGNATURE_OVERHEAD: usize = 8192;
const MAX_TEXT_CHARS: usize = 256;
const MAX_FIELD_DEPTH: usize = 32;

const UNREADABLE: &str = "The PDF could not be prepared for signing.";
const CREATE_FAILED: &str = "The signature could not be created. The document is unchanged.";
const NOT_CMS: &str = "The signature value is not a supported CMS signature.";
const MISPLACED: &str = "The signature value is not where its byte range says.";

// Bridge only encoded keys and signatures between P-256's current RustCrypto traits
// and the stable CMS/X.509 builders. Cryptographic operations stay in p256.
struct P256Signer<'a>(&'a p256::ecdsa::SigningKey);

#[derive(Clone)]
struct P256PublicKey(p256::ecdsa::VerifyingKey);

struct P256Signature(p256::ecdsa::DerSignature);

impl rsa::signature::Keypair for P256Signer<'_> {
    type VerifyingKey = P256PublicKey;

    fn verifying_key(&self) -> Self::VerifyingKey {
        P256PublicKey(*self.0.verifying_key())
    }
}

impl EncodePublicKey for P256PublicKey {
    fn to_public_key_der(&self) -> x509_cert::spki::Result<der::Document> {
        let document = p256::pkcs8::EncodePublicKey::to_public_key_der(&self.0)
            .map_err(|_| x509_cert::spki::Error::KeyMalformed)?;
        Ok(der::Document::try_from(document.as_bytes())?)
    }
}

impl x509_cert::spki::DynSignatureAlgorithmIdentifier for P256Signer<'_> {
    fn signature_algorithm_identifier(&self) -> x509_cert::spki::Result<AlgorithmIdentifierOwned> {
        Ok(AlgorithmIdentifierOwned {
            oid: rfc5912::ECDSA_WITH_SHA_256,
            parameters: None,
        })
    }
}

impl rsa::signature::Signer<P256Signature> for P256Signer<'_> {
    fn try_sign(&self, message: &[u8]) -> Result<P256Signature, rsa::signature::Error> {
        p256::ecdsa::signature::Signer::try_sign(self.0, message)
            .map(P256Signature)
            .map_err(|_| rsa::signature::Error::new())
    }
}

impl x509_cert::spki::SignatureBitStringEncoding for P256Signature {
    fn to_bitstring(&self) -> der::Result<der::asn1::BitString> {
        der::asn1::BitString::from_bytes(self.0.as_bytes())
    }
}

enum SignerKey {
    Rsa(Box<rsa::RsaPrivateKey>),
    P256(p256::ecdsa::SigningKey),
}

impl SignerKey {
    fn from_pkcs8(der: &[u8]) -> Result<Self, String> {
        let info =
            PrivateKeyInfo::try_from(der).map_err(|_| "The private key could not be read.")?;
        if info.algorithm.oid == rfc5912::RSA_ENCRYPTION {
            let key = rsa::RsaPrivateKey::from_pkcs8_der(der)
                .map_err(|_| "The RSA private key could not be read.")?;
            if key.size() * 8 < MIN_RSA_BITS {
                return Err("RSA keys shorter than 2048 bits are not accepted.".into());
            }
            Ok(Self::Rsa(Box::new(key)))
        } else if info.algorithm.oid == rfc5912::ID_EC_PUBLIC_KEY {
            <p256::ecdsa::SigningKey as p256::pkcs8::DecodePrivateKey>::from_pkcs8_der(der)
                .map(Self::P256)
                .map_err(|_| "Only P-256 elliptic-curve keys are supported.".into())
        } else {
            Err("Only RSA and P-256 keys are supported.".into())
        }
    }

    fn public_key_der(&self) -> Result<Vec<u8>, String> {
        match self {
            Self::Rsa(key) => rsa::RsaPublicKey::from(key.as_ref()).to_public_key_der(),
            Self::P256(key) => P256PublicKey(*key.verifying_key()).to_public_key_der(),
        }
        .map(|document| document.as_bytes().to_vec())
        .map_err(|_| "The public key could not be encoded.".into())
    }

    fn description(&self) -> String {
        match self {
            Self::Rsa(key) => format!("RSA {}-bit", key.size() * 8),
            Self::P256(_) => "ECDSA P-256".into(),
        }
    }
}

/// What the user needs to confirm before signing; never includes key material.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertificateSummary {
    pub subject: String,
    pub issuer: String,
    pub not_before: String,
    pub not_after: String,
    pub key_type: String,
    pub chain_length: usize,
    pub self_signed: bool,
}

/// A decrypted signing key and its certificate chain, leaf first.
pub struct SigningIdentity {
    key: SignerKey,
    chain: Vec<Certificate>,
    pub summary: CertificateSummary,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Certification {
    #[default]
    None,
    NoChanges,
    FormFilling,
    FormFillingAndComments,
}

impl Certification {
    /// The DocMDP permission level when the signature certifies the document.
    fn permission(self) -> Option<i64> {
        match self {
            Self::None => None,
            Self::NoChanges => Some(1),
            Self::FormFilling => Some(2),
            Self::FormFillingAndComments => Some(3),
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SignRequest {
    pub reason: String,
    pub location: String,
    pub certification: Certification,
    /// Draw the signature on a page; without it the signature has no visible appearance.
    pub appearance: Option<SignatureAppearance>,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SignatureStatus {
    /// The signed bytes are unchanged and the signature matches the embedded certificate.
    Valid,
    /// The signed bytes no longer match the signed digest.
    Modified,
    Invalid,
    Unsupported,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    pub field: String,
    pub signer: Option<String>,
    pub issuer: Option<String>,
    pub signed_at: Option<String>,
    pub reason: Option<String>,
    pub sub_filter: Option<String>,
    pub status: SignatureStatus,
    pub message: String,
    pub covers_whole_document: bool,
    pub certification: Option<i64>,
    /// The signer's certificate first, then each issuer found for it.
    pub certificates: Vec<CertificateDetails>,
    pub trust: Option<TrustStatus>,
    pub trust_message: String,
    /// The length of the file as signed, which is also the signed revision.
    pub revision_length: Option<usize>,
    /// What changed after this signature, when it does not cover the whole document.
    pub changes: Vec<RevisionChange>,
    /// Whether those changes are allowed by the document's certification, when certified.
    pub changes_permitted: Option<bool>,
}

/// Opens a PKCS #12 identity and checks that its key matches a currently valid signing certificate.
pub fn load_identity(
    data: &[u8],
    password: &str,
    now: SystemTime,
) -> Result<SigningIdentity, String> {
    if data.len() > MAX_IDENTITY_BYTES {
        return Err("The certificate file is too large.".into());
    }
    let store = KeyStore::from_pkcs12(data, password).map_err(|_| {
        "The certificate file could not be opened. Check the password and that it is a PKCS #12 (.p12 or .pfx) file."
    })?;
    let (_, entry) = store
        .private_key_chain()
        .ok_or("The certificate file has no private key with a certificate.")?;
    let chain = entry
        .chain()
        .iter()
        .map(|certificate| Certificate::from_der(certificate.as_der()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "A certificate in the file could not be read.")?;
    let leaf = chain
        .first()
        .ok_or("The certificate file has no signing certificate.")?;
    let key = SignerKey::from_pkcs8(entry.key())?;
    let leaf_key = leaf
        .tbs_certificate
        .subject_public_key_info
        .to_der()
        .map_err(|_| "The certificate's public key could not be read.")?;
    if key.public_key_der()? != leaf_key {
        return Err("The private key does not belong to the signing certificate.".into());
    }
    let validity = &leaf.tbs_certificate.validity;
    let now = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    if now < validity.not_before.to_unix_duration() {
        return Err("The certificate is not valid yet.".into());
    }
    if now > validity.not_after.to_unix_duration() {
        return Err("The certificate has expired.".into());
    }
    if !allows_signing(leaf) {
        return Err("The certificate is not allowed to create digital signatures.".into());
    }
    let tbs = &leaf.tbs_certificate;
    let summary = CertificateSummary {
        subject: tbs.subject.to_string(),
        issuer: tbs.issuer.to_string(),
        not_before: calendar_date(validity.not_before.to_unix_duration().as_secs()),
        not_after: calendar_date(validity.not_after.to_unix_duration().as_secs()),
        key_type: key.description(),
        chain_length: chain.len(),
        self_signed: tbs.subject == tbs.issuer,
    };
    Ok(SigningIdentity {
        key,
        chain,
        summary,
    })
}

fn allows_signing(certificate: &Certificate) -> bool {
    let Some(extension) = certificate
        .tbs_certificate
        .extensions
        .iter()
        .flatten()
        .find(|extension| extension.extn_id == rfc5280::ID_CE_KEY_USAGE)
    else {
        return true;
    };
    KeyUsage::from_der(extension.extn_value.as_bytes()).is_ok_and(|usage| {
        usage.0.contains(KeyUsages::DigitalSignature) || usage.0.contains(KeyUsages::NonRepudiation)
    })
}

/// Appends an invisible signature field on the first page and signs the resulting file.
pub fn sign(
    bytes: &[u8],
    identity: &SigningIdentity,
    request: &SignRequest,
    now: SystemTime,
) -> Result<Vec<u8>, String> {
    let doc = load(bytes)?;
    if doc.xref_start == 0 || !xref_offset_is_exact(bytes, doc.xref_start) {
        return Err(
            "This PDF's cross-reference table is damaged. Save a repaired copy before signing."
                .into(),
        );
    }
    let certify = request.certification.permission();
    if certify.is_some() && !signature_fields(&doc).is_empty() {
        return Err(
            "Only the first signature can certify a document. Sign without certification.".into(),
        );
    }
    if document_certification(&doc) == Some(1) {
        return Err("The document's certification does not allow further signatures.".into());
    }
    let reason = optional_text(&request.reason)?;
    let location = optional_text(&request.location)?;
    let pages = doc.get_pages();
    let page_number = request
        .appearance
        .as_ref()
        .map_or(1, |appearance| appearance.page);
    let page_id = *pages
        .get(&page_number)
        .ok_or("The page for the signature appearance does not exist.")?;
    let catalog_id = doc
        .trailer
        .get(b"Root")
        .and_then(Object::as_reference)
        .map_err(|_| UNREADABLE)?;
    let field_name = unused_field_name(&doc);
    let reserved = identity
        .chain
        .iter()
        .map(|certificate| certificate.to_der().map(|der| der.len()))
        .sum::<Result<usize, _>>()
        .map_err(|_| CREATE_FAILED)?
        + SIGNATURE_OVERHEAD;

    let placement = request
        .appearance
        .as_ref()
        .map(|appearance| appearance::place(&doc, page_id, appearance.corner))
        .transpose()?;
    let mut update = IncrementalDocument::create_from(bytes.to_vec(), doc);
    let mut signature = dictionary! {
        "Type" => "Sig",
        "Filter" => "Adobe.PPKLite",
        "SubFilter" => "ETSI.CAdES.detached",
        "ByteRange" => vec![
            Object::Integer(0),
            Object::Integer(BYTE_RANGE_PLACEHOLDER),
            Object::Integer(BYTE_RANGE_PLACEHOLDER),
            Object::Integer(BYTE_RANGE_PLACEHOLDER),
        ],
        "Contents" => Object::String(vec![0; reserved], StringFormat::Hexadecimal),
        "M" => Object::string_literal(pdf_date(now)),
    };
    if let Some(reason) = reason {
        signature.set("Reason", reason);
    }
    if let Some(location) = location {
        signature.set("Location", location);
    }
    if let Some(level) = certify {
        signature.set(
            "Reference",
            vec![Object::Dictionary(dictionary! {
                "Type" => "SigRef",
                "TransformMethod" => "DocMDP",
                "TransformParams" => dictionary! {
                    "Type" => "TransformParams",
                    "P" => Object::Integer(level),
                    "V" => "1.2",
                },
            })],
        );
    }
    let signature_id = update.new_document.add_object(signature);
    let mut widget = dictionary! {
        "Type" => "Annot",
        "Subtype" => "Widget",
        "FT" => "Sig",
        "T" => Object::string_literal(field_name),
        "V" => signature_id,
        // Print and Locked.
        "F" => Object::Integer(132),
        "Rect" => vec![Object::Integer(0); 4],
        "P" => page_id,
    };
    if let Some(placement) = &placement {
        let (year, month, day, hour, minute, _) = utc_fields(
            now.duration_since(UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_secs()),
        );
        let text = appearance::lines(
            &identity.summary.subject,
            &format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02} UTC"),
            &request.reason,
        );
        let streams = appearance::build(&mut update.new_document, placement, &text);
        widget.set(
            "Rect",
            placement
                .rect
                .iter()
                .map(|value| Object::Real(*value as f32))
                .collect::<Vec<_>>(),
        );
        widget.set("AP", streams);
    }
    let widget_id = update.new_document.add_object(widget);

    let page = update
        .get_prev_documents()
        .get_dictionary(page_id)
        .map_err(|_| UNREADABLE)?
        .clone();
    let page = append_item(&mut update, page, b"Annots", Object::Reference(widget_id))?;
    update.new_document.set_object(page_id, page);

    let mut catalog = update
        .get_prev_documents()
        .get_dictionary(catalog_id)
        .map_err(|_| UNREADABLE)?
        .clone();
    let field = Object::Reference(widget_id);
    match catalog.get(b"AcroForm").ok().cloned() {
        Some(Object::Reference(form_id)) => {
            let form = update
                .get_prev_documents()
                .get_dictionary(form_id)
                .map_err(|_| UNREADABLE)?
                .clone();
            let form = signature_form(&mut update, form, field)?;
            update.new_document.set_object(form_id, form);
        }
        Some(Object::Dictionary(form)) => {
            let form = signature_form(&mut update, form, field)?;
            catalog.set("AcroForm", form);
        }
        _ => {
            let form = update.new_document.add_object(dictionary! {
                "Fields" => vec![field],
                "SigFlags" => Object::Integer(3),
            });
            catalog.set("AcroForm", form);
        }
    }
    if certify.is_some() {
        let prev = update.get_prev_documents();
        let mut permissions = catalog
            .get(b"Perms")
            .ok()
            .and_then(|perms| deref(prev, perms).as_dict().ok())
            .cloned()
            .unwrap_or_default();
        permissions.set("DocMDP", signature_id);
        catalog.set("Perms", permissions);
    }
    update.new_document.set_object(catalog_id, catalog);

    let mut output = Vec::with_capacity(bytes.len() + reserved * 2 + 4096);
    update.save_to(&mut output).map_err(|_| CREATE_FAILED)?;
    let (start, end) = placeholder_span(&output, bytes.len(), reserved)?;
    write_byte_range(&mut output, bytes.len(), start, end)?;
    let digest = Sha256::new()
        .chain_update(&output[..start])
        .chain_update(&output[end..])
        .finalize();
    let value = signed_data(identity, &digest)?;
    let hex: String = value.iter().map(|byte| format!("{byte:02X}")).collect();
    if hex.len() > end - start - 2 {
        return Err("The certificate chain is too large to embed in the signature.".into());
    }
    output[start + 1..start + 1 + hex.len()].copy_from_slice(hex.as_bytes());
    Ok(output)
}

/// How far from the end of the file the final `startxref` keyword is searched for.
const STARTXREF_SEARCH_BYTES: usize = 1024;

/// True when the final `startxref` names `offset` and a cross-reference section starts there.
/// The reader silently corrects small offset errors, and an incremental update built on a
/// corrected offset would carry a `/Prev` that other readers cannot follow.
fn xref_offset_is_exact(bytes: &[u8], offset: usize) -> bool {
    let tail = &bytes[bytes.len().saturating_sub(STARTXREF_SEARCH_BYTES)..];
    let Some(keyword) = tail.windows(9).rposition(|window| window == b"startxref") else {
        return false;
    };
    let digits: String = tail[keyword + 9..]
        .iter()
        .skip_while(|byte| byte.is_ascii_whitespace())
        .take_while(|byte| byte.is_ascii_digit())
        .map(|byte| char::from(*byte))
        .collect();
    if digits.parse::<usize>().ok() != Some(offset) {
        return false;
    }
    bytes
        .get(offset..)
        .is_some_and(|section| section.starts_with(b"xref") || starts_indirect_object(section))
}

/// Whether `bytes` begins with an `N G obj` header, as a cross-reference stream does.
fn starts_indirect_object(bytes: &[u8]) -> bool {
    let mut rest = bytes;
    for _ in 0..2 {
        let digits = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
        let spaces = rest[digits..]
            .iter()
            .take_while(|byte| byte.is_ascii_whitespace())
            .count();
        if digits == 0 || spaces == 0 {
            return false;
        }
        rest = &rest[digits + spaces..];
    }
    rest.starts_with(b"obj")
}

/// Adds the field and sets SignaturesExist and AppendOnly.
fn signature_form(
    update: &mut IncrementalDocument,
    form: Dictionary,
    field: Object,
) -> Result<Dictionary, String> {
    let mut form = append_item(update, form, b"Fields", field)?;
    let flags = form.get(b"SigFlags").and_then(Object::as_i64).unwrap_or(0);
    form.set("SigFlags", Object::Integer(flags | 3));
    Ok(form)
}

/// Appends to an array entry that may be direct or an indirect object of its own.
fn append_item(
    update: &mut IncrementalDocument,
    mut owner: Dictionary,
    key: &[u8],
    item: Object,
) -> Result<Dictionary, String> {
    match owner.get(key).ok().cloned() {
        Some(Object::Reference(id)) => {
            update
                .opt_clone_object_to_new_document(id)
                .map_err(|_| UNREADABLE)?;
            update
                .new_document
                .get_object_mut(id)
                .and_then(Object::as_array_mut)
                .map_err(|_| UNREADABLE)?
                .push(item);
        }
        Some(Object::Array(mut items)) => {
            items.push(item);
            owner.set(key.to_vec(), items);
        }
        _ => owner.set(key.to_vec(), vec![item]),
    }
    Ok(owner)
}

/// Locates the single zero-filled `/Contents` placeholder written after the previous revision.
fn placeholder_span(output: &[u8], from: usize, reserved: usize) -> Result<(usize, usize), String> {
    let digits = reserved * 2;
    let mut spans = Vec::new();
    let mut cursor = from;
    while let Some(offset) = find(&output[cursor..], b"/Contents") {
        let mut start = cursor + offset + b"/Contents".len();
        while output.get(start).is_some_and(u8::is_ascii_whitespace) {
            start += 1;
        }
        let end = start + digits + 2;
        if output.get(start) == Some(&b'<')
            && output.get(end - 1) == Some(&b'>')
            && output[start + 1..end - 1]
                .iter()
                .all(|&digit| digit == b'0')
        {
            spans.push((start, end));
        }
        cursor = start;
    }
    match spans.as_slice() {
        [span] => Ok(*span),
        _ => Err(CREATE_FAILED.into()),
    }
}

fn write_byte_range(
    output: &mut [u8],
    from: usize,
    start: usize,
    end: usize,
) -> Result<(), String> {
    let key = from + find(&output[from..], b"/ByteRange").ok_or(CREATE_FAILED)?;
    if find(&output[key + 1..], b"/ByteRange").is_some() {
        return Err(CREATE_FAILED.into());
    }
    let open = key
        + output[key..]
            .iter()
            .position(|&byte| byte == b'[')
            .ok_or(CREATE_FAILED)?;
    let close = open
        + output[open..]
            .iter()
            .position(|&byte| byte == b']')
            .ok_or(CREATE_FAILED)?;
    let text = format!("0 {start} {end} {}", output.len() - end);
    let slot = &mut output[open + 1..close];
    if text.len() > slot.len() {
        return Err(CREATE_FAILED.into());
    }
    slot.fill(b' ');
    slot[..text.len()].copy_from_slice(text.as_bytes());
    Ok(())
}

/// ESS signing-certificate-v2 value, required by PAdES to bind the signer's certificate.
#[derive(Sequence)]
struct EssCertIdV2 {
    cert_hash: OctetString,
}

#[derive(Sequence)]
struct SigningCertificateV2 {
    certs: Vec<EssCertIdV2>,
}

fn signed_data(identity: &SigningIdentity, digest: &[u8]) -> Result<Vec<u8>, String> {
    let leaf = identity.chain.first().ok_or(CREATE_FAILED)?;
    let sid = SignerIdentifier::IssuerAndSerialNumber(IssuerAndSerialNumber {
        issuer: leaf.tbs_certificate.issuer.clone(),
        serial_number: leaf.tbs_certificate.serial_number.clone(),
    });
    let digest_algorithm = AlgorithmIdentifierOwned {
        oid: rfc5912::ID_SHA_256,
        parameters: None,
    };
    let content = EncapsulatedContentInfo {
        econtent_type: rfc5911::ID_DATA,
        econtent: None,
    };
    let certificate_hash = Sha256::digest(leaf.to_der().map_err(|_| CREATE_FAILED)?);
    let signing_certificate = Attribute {
        oid: rfc5911::ID_AA_SIGNING_CERTIFICATE_V_2,
        values: SetOfVec::try_from(vec![Any::encode_from(&SigningCertificateV2 {
            certs: vec![EssCertIdV2 {
                cert_hash: OctetString::new(certificate_hash.to_vec())
                    .map_err(|_| CREATE_FAILED)?,
            }],
        })
        .map_err(|_| CREATE_FAILED)?])
        .map_err(|_| CREATE_FAILED)?,
    };
    let signer_info = match &identity.key {
        SignerKey::Rsa(key) => {
            let signer = rsa::pkcs1v15::SigningKey::<Sha256>::new(key.as_ref().clone());
            let mut builder = SignerInfoBuilder::new(
                &signer,
                sid,
                digest_algorithm.clone(),
                &content,
                Some(digest),
            )
            .map_err(|_| CREATE_FAILED)?;
            builder
                .add_signed_attribute(signing_certificate)
                .map_err(|_| CREATE_FAILED)?;
            // The randomized path blinds the private-key operation.
            builder.build_with_rng::<rsa::pkcs1v15::Signature>(&mut rsa::rand_core::OsRng)
        }
        SignerKey::P256(key) => {
            let signer = P256Signer(key);
            let mut builder = SignerInfoBuilder::new(
                &signer,
                sid,
                digest_algorithm.clone(),
                &content,
                Some(digest),
            )
            .map_err(|_| CREATE_FAILED)?;
            builder
                .add_signed_attribute(signing_certificate)
                .map_err(|_| CREATE_FAILED)?;
            builder.build::<P256Signature>()
        }
    }
    .map_err(|_| CREATE_FAILED)?;
    let certificates = identity
        .chain
        .iter()
        .cloned()
        .map(CertificateChoices::Certificate)
        .collect::<Vec<_>>();
    let signed = SignedData {
        version: CmsVersion::V1,
        digest_algorithms: DigestAlgorithmIdentifiers::try_from(vec![digest_algorithm])
            .map_err(|_| CREATE_FAILED)?,
        encap_content_info: content,
        certificates: Some(CertificateSet::try_from(certificates).map_err(|_| CREATE_FAILED)?),
        crls: None,
        signer_infos: SignerInfos::try_from(vec![signer_info]).map_err(|_| CREATE_FAILED)?,
    };
    ContentInfo {
        content_type: rfc5911::ID_SIGNED_DATA,
        content: Any::encode_from(&signed).map_err(|_| CREATE_FAILED)?,
    }
    .to_der()
    .map_err(|_| CREATE_FAILED.into())
}

/// Checks every signature field in the document against the bytes it claims to sign.
pub fn verify(bytes: &[u8]) -> Result<Vec<SignatureInfo>, String> {
    verify_with(bytes, &[])
}

/// Like `verify`, also checking each signer's chain against certificates the user trusts.
pub fn verify_with(bytes: &[u8], anchors: &[Certificate]) -> Result<Vec<SignatureInfo>, String> {
    verify_with_lists(bytes, anchors, &[])
}

/// Like `verify_with`, also accepting chains that reach a CA in one of the loaded trust lists.
pub fn verify_with_lists(
    bytes: &[u8],
    anchors: &[Certificate],
    lists: &[TrustList],
) -> Result<Vec<SignatureInfo>, String> {
    let doc =
        Document::load_mem(bytes).map_err(|_| "The PDF could not be read by the local engine.")?;
    if doc.trailer.has(b"Encrypt") {
        return Err("Signatures in password-protected PDFs cannot be checked yet.".into());
    }
    Ok(signature_fields(&doc)
        .into_iter()
        .map(|(field, signature)| {
            let mut info = SignatureInfo {
                field,
                signer: None,
                issuer: None,
                signed_at: text_entry(&signature, b"M"),
                reason: text_entry(&signature, b"Reason"),
                sub_filter: signature
                    .get(b"SubFilter")
                    .and_then(Object::as_name)
                    .ok()
                    .map(|name| String::from_utf8_lossy(name).into_owned()),
                status: SignatureStatus::Valid,
                message: String::new(),
                covers_whole_document: false,
                certification: certification_level(&doc, &signature),
                certificates: Vec::new(),
                trust: None,
                trust_message: String::new(),
                revision_length: None,
                changes: Vec::new(),
                changes_permitted: None,
            };
            match check_signature(bytes, &signature, anchors, lists, &mut info) {
                Ok(message) => info.message = message,
                Err((status, message)) => {
                    info.status = status;
                    info.message = message;
                }
            }
            describe_later_changes(bytes, &doc, &mut info);
            info
        })
        .collect())
}

/// Lists what changed after a signature that does not cover the whole file, and whether a
/// certified document allows it.
fn describe_later_changes(bytes: &[u8], current: &Document, info: &mut SignatureInfo) {
    let Some(length) = info.revision_length.filter(|_| !info.covers_whole_document) else {
        return;
    };
    let Ok(signed) = Document::load_mem(&bytes[..length]) else {
        info.changes.push(RevisionChange {
            kind: inspect::ChangeKind::Other,
            description: "The signed revision could not be read to compare it.".into(),
        });
        return;
    };
    info.changes = inspect::revision_changes(&signed, current, true);
    info.changes_permitted = document_certification(current)
        .map(|level| inspect::changes_permitted(level, &info.changes));
    if info.status != SignatureStatus::Valid {
        return;
    }
    // Field locks (FieldMDP) come from the signed revision; a change to a locked field makes the
    // signature invalid, and a lock that cannot be read leaves the result unknown.
    match locks::signature_locks(&signed, &info.field) {
        Ok(None) => {}
        Ok(Some(locks)) => {
            let changed = locks::locked_changes(&signed, current, &locks);
            if !changed.is_empty() {
                info.status = SignatureStatus::Invalid;
                info.message = format!(
                    "A field this signature locks was changed after signing: {}.",
                    changed.join(", ")
                );
            }
        }
        Err(()) => {
            info.status = SignatureStatus::Unsupported;
            info.message =
                "This signature locks form fields in a way NavPDF cannot read, so later changes \
                 could not be checked against it."
                    .into();
        }
    }
}

/// The DER of a certificate carried in one of the document's signatures, by its fingerprint.
pub fn embedded_certificate(bytes: &[u8], wanted: &str) -> Result<Vec<u8>, String> {
    let doc =
        Document::load_mem(bytes).map_err(|_| "The PDF could not be read by the local engine.")?;
    signature_fields(&doc)
        .iter()
        .filter_map(|(_, signature)| signature.get(b"Contents").and_then(Object::as_str).ok())
        .filter_map(der_element)
        .filter_map(|der| ContentInfo::from_der(der).ok())
        .filter_map(|info| info.content.decode_as::<SignedData>().ok())
        .flat_map(|signed| {
            signed
                .certificates
                .map(|set| set.0.into_vec())
                .unwrap_or_default()
        })
        .filter_map(|choice| match choice {
            CertificateChoices::Certificate(certificate) => certificate.to_der().ok(),
            _ => None,
        })
        .find(|der| fingerprint(der) == wanted)
        .ok_or_else(|| "That certificate is not in this document's signatures.".into())
}

/// The bytes of the revision a signature covers, for viewing the document as signed.
pub fn signed_revision(bytes: &[u8], field: &str) -> Result<Vec<u8>, String> {
    let signature = verify(bytes)?
        .into_iter()
        .find(|signature| signature.field == field)
        .ok_or("That signature is no longer in the document.")?;
    match (signature.revision_length, signature.status) {
        (Some(length), SignatureStatus::Valid | SignatureStatus::Unsupported) => {
            Ok(bytes[..length].to_vec())
        }
        (Some(_), _) => {
            Err("The signed version cannot be shown because the signature does not verify.".into())
        }
        (None, _) => Err("The signature's byte range does not identify a signed version.".into()),
    }
}

/// Accepts a saved candidate only when its newest signature is valid and covers the whole file.
pub fn validate_signed(bytes: &[u8], expected_pages: u32) -> Result<(), String> {
    const NOT_VERIFIED: &str = "The signed copy did not verify. Nothing was saved.";
    if load(bytes)?.get_pages().len() != expected_pages as usize {
        return Err("The signed copy has an unexpected page count. Nothing was saved.".into());
    }
    let newest = verify(bytes)?
        .into_iter()
        .find(|signature| signature.covers_whole_document)
        .ok_or(NOT_VERIFIED)?;
    if newest.status != SignatureStatus::Valid {
        return Err(NOT_VERIFIED.into());
    }
    Ok(())
}

type Failure = (SignatureStatus, String);

fn check_signature(
    bytes: &[u8],
    signature: &Dictionary,
    anchors: &[Certificate],
    lists: &[TrustList],
    info: &mut SignatureInfo,
) -> Result<String, Failure> {
    let invalid = |message: &str| (SignatureStatus::Invalid, message.to_string());
    let unsupported = |message: &str| (SignatureStatus::Unsupported, message.to_string());
    let range: Vec<i64> = signature
        .get(b"ByteRange")
        .and_then(Object::as_array)
        .map(|items| items.iter().filter_map(|item| item.as_i64().ok()).collect())
        .unwrap_or_default();
    let &[0, first_end, second_start, second_len] = range.as_slice() else {
        return Err(invalid("The signature's byte range is malformed."));
    };
    let (Ok(first_end), Ok(second_start), Ok(second_len)) = (
        usize::try_from(first_end),
        usize::try_from(second_start),
        usize::try_from(second_len),
    ) else {
        return Err(invalid("The signature's byte range is malformed."));
    };
    let second_end = second_start
        .checked_add(second_len)
        .filter(|end| *end <= bytes.len())
        .ok_or_else(|| invalid("The signature's byte range is malformed."))?;
    if first_end == 0
        || second_start < first_end + 2
        || bytes[first_end] != b'<'
        || bytes[second_start - 1] != b'>'
    {
        return Err(invalid(MISPLACED));
    }
    let contents = signature
        .get(b"Contents")
        .and_then(Object::as_str)
        .map_err(|_| invalid("The signature has no value."))?;
    if decode_hex(&bytes[first_end + 1..second_start - 1]).as_deref() != Some(contents) {
        return Err(invalid(MISPLACED));
    }
    info.covers_whole_document = second_end == bytes.len();
    info.revision_length = Some(second_end);

    let der = der_element(contents).ok_or_else(|| unsupported(NOT_CMS))?;
    let content_info = ContentInfo::from_der(der).map_err(|_| unsupported(NOT_CMS))?;
    if content_info.content_type != rfc5911::ID_SIGNED_DATA {
        return Err(unsupported(NOT_CMS));
    }
    let signed = content_info
        .content
        .decode_as::<SignedData>()
        .map_err(|_| unsupported(NOT_CMS))?;
    let [signer] = signed.signer_infos.0.as_slice() else {
        return Err(unsupported(
            "Signatures with several signers are not supported.",
        ));
    };
    let certificate = signer_certificate(&signed, &signer.sid)
        .ok_or_else(|| invalid("The signer's certificate is not included in the signature."))?;
    info.signer = Some(certificate.tbs_certificate.subject.to_string());
    info.issuer = Some(certificate.tbs_certificate.issuer.to_string());
    let embedded: Vec<&Certificate> = signed
        .certificates
        .iter()
        .flat_map(|set| set.0.iter())
        .filter_map(|choice| match choice {
            CertificateChoices::Certificate(certificate) => Some(certificate),
            _ => None,
        })
        .collect();
    let signed_at = info
        .signed_at
        .as_deref()
        .and_then(inspect::parse_pdf_date)
        .unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_secs())
        });
    let chain = inspect::evaluate_with_lists(
        certificate,
        &embedded,
        anchors,
        lists,
        signed_at,
        allows_signing(certificate),
    );
    info.certificates = chain.certificates;
    info.trust = Some(chain.trust);
    info.trust_message = chain.message;
    let digest = content_digest(
        signer.digest_alg.oid,
        &[&bytes[..first_end], &bytes[second_start..second_end]],
    )
    .ok_or_else(|| unsupported("The signature uses an unsupported digest algorithm."))?;
    let attributes = signer
        .signed_attrs
        .as_ref()
        .ok_or_else(|| unsupported("Signatures without signed attributes are not supported."))?;
    let message_digest = attributes
        .iter()
        .find(|attribute| attribute.oid == rfc5911::ID_MESSAGE_DIGEST)
        .and_then(|attribute| attribute.values.iter().next())
        .and_then(|value| value.decode_as::<OctetString>().ok())
        .ok_or_else(|| invalid("The signature has no message digest."))?;
    if message_digest.as_bytes() != digest.as_slice() {
        return Err((
            SignatureStatus::Modified,
            "The signed content was changed after signing.".into(),
        ));
    }
    let signed_attributes = attributes.to_der().map_err(|_| unsupported(NOT_CMS))?;
    match verify_value(
        certificate,
        signer.signature_algorithm.oid,
        signer.digest_alg.oid,
        &signed_attributes,
        signer.signature.as_bytes(),
    ) {
        Some(true) if info.covers_whole_document => Ok("The signed content is unchanged.".into()),
        Some(true) => Ok(
            "The signed revision is unchanged, but the document was changed after this signature."
                .into(),
        ),
        Some(false) => Err(invalid(
            "The signature does not match the signer's certificate.",
        )),
        None => Err(unsupported("The signature algorithm is not supported.")),
    }
}

fn signer_certificate<'a>(
    signed: &'a SignedData,
    sid: &SignerIdentifier,
) -> Option<&'a Certificate> {
    let SignerIdentifier::IssuerAndSerialNumber(id) = sid else {
        return None;
    };
    signed
        .certificates
        .as_ref()?
        .0
        .iter()
        .find_map(|choice| match choice {
            CertificateChoices::Certificate(certificate)
                if certificate.tbs_certificate.issuer == id.issuer
                    && certificate.tbs_certificate.serial_number == id.serial_number =>
            {
                Some(certificate)
            }
            _ => None,
        })
}

fn content_digest(algorithm: ObjectIdentifier, parts: &[&[u8]]) -> Option<Vec<u8>> {
    fn hash<D: Digest>(parts: &[&[u8]]) -> Vec<u8> {
        let mut digest = D::new();
        for part in parts {
            digest.update(part);
        }
        digest.finalize().to_vec()
    }
    if algorithm == rfc5912::ID_SHA_256 {
        Some(hash::<Sha256>(parts))
    } else if algorithm == rfc5912::ID_SHA_384 {
        Some(hash::<Sha384>(parts))
    } else if algorithm == rfc5912::ID_SHA_512 {
        Some(hash::<Sha512>(parts))
    } else {
        None
    }
}

/// `None` when the algorithm or key type is unsupported.
fn verify_value(
    certificate: &Certificate,
    algorithm: ObjectIdentifier,
    digest: ObjectIdentifier,
    message: &[u8],
    value: &[u8],
) -> Option<bool> {
    use rsa::pkcs1v15::VerifyingKey;
    let key = certificate
        .tbs_certificate
        .subject_public_key_info
        .to_der()
        .ok()?;
    let rsa_algorithms = [
        rfc5912::RSA_ENCRYPTION,
        rfc5912::SHA_256_WITH_RSA_ENCRYPTION,
        rfc5912::SHA_384_WITH_RSA_ENCRYPTION,
        rfc5912::SHA_512_WITH_RSA_ENCRYPTION,
    ];
    if rsa_algorithms.contains(&algorithm) {
        let key = rsa::RsaPublicKey::from_public_key_der(&key).ok()?;
        let Ok(signature) = rsa::pkcs1v15::Signature::try_from(value) else {
            return Some(false);
        };
        return if digest == rfc5912::ID_SHA_256 {
            Some(
                VerifyingKey::<Sha256>::new(key)
                    .verify(message, &signature)
                    .is_ok(),
            )
        } else if digest == rfc5912::ID_SHA_384 {
            Some(
                VerifyingKey::<Sha384>::new(key)
                    .verify(message, &signature)
                    .is_ok(),
            )
        } else if digest == rfc5912::ID_SHA_512 {
            Some(
                VerifyingKey::<Sha512>::new(key)
                    .verify(message, &signature)
                    .is_ok(),
            )
        } else {
            None
        };
    }
    if algorithm == rfc5912::ECDSA_WITH_SHA_256 && digest == rfc5912::ID_SHA_256 {
        let key =
            <p256::ecdsa::VerifyingKey as p256::pkcs8::DecodePublicKey>::from_public_key_der(&key)
                .ok()?;
        let Ok(signature) = p256::ecdsa::DerSignature::try_from(value) else {
            return Some(false);
        };
        return Some(p256::ecdsa::signature::Verifier::verify(&key, message, &signature).is_ok());
    }
    None
}

/// The complete DER element at the start of a zero-padded signature value.
fn der_element(bytes: &[u8]) -> Option<&[u8]> {
    let mut reader = der::SliceReader::new(bytes).ok()?;
    let header = der::Header::decode(&mut reader).ok()?;
    let length = (header.encoded_len().ok()? + header.length).ok()?;
    bytes.get(..usize::try_from(length).ok()?)
}

fn decode_hex(text: &[u8]) -> Option<Vec<u8>> {
    let digits: Vec<u32> = text
        .iter()
        .filter(|byte| !byte.is_ascii_whitespace())
        .map(|&byte| char::from(byte).to_digit(16))
        .collect::<Option<_>>()?;
    Some(
        digits
            .chunks(2)
            .map(|pair| (pair[0] * 16 + pair.get(1).copied().unwrap_or(0)) as u8)
            .collect(),
    )
}

/// Signature fields that carry a signature value, with fully qualified names.
fn signature_fields(doc: &Document) -> Vec<(String, Dictionary)> {
    let mut found = Vec::new();
    let Some(fields) = form_fields(doc) else {
        return found;
    };
    let mut visited = HashSet::new();
    for field in fields {
        collect_fields(doc, field, "", None, 0, &mut visited, &mut found);
    }
    found
}

fn form_fields(doc: &Document) -> Option<&Vec<Object>> {
    let catalog = doc.catalog().ok()?;
    let form = deref(doc, catalog.get(b"AcroForm").ok()?).as_dict().ok()?;
    deref(doc, form.get(b"Fields").ok()?).as_array().ok()
}

fn collect_fields<'a>(
    doc: &'a Document,
    object: &'a Object,
    parent: &str,
    inherited_type: Option<&'a [u8]>,
    depth: usize,
    visited: &mut HashSet<lopdf::ObjectId>,
    found: &mut Vec<(String, Dictionary)>,
) {
    if depth > MAX_FIELD_DEPTH {
        return;
    }
    if let Object::Reference(id) = object {
        if !visited.insert(*id) {
            return;
        }
    }
    let Ok(field) = deref(doc, object).as_dict() else {
        return;
    };
    let name = match field.get(b"T").and_then(Object::as_str).map(decode_text) {
        Ok(partial) if parent.is_empty() => partial,
        Ok(partial) => format!("{parent}.{partial}"),
        Err(_) => parent.to_string(),
    };
    let field_type = field
        .get(b"FT")
        .and_then(Object::as_name)
        .ok()
        .or(inherited_type);
    if field_type == Some(b"Sig".as_slice()) {
        if let Some(value) = field
            .get(b"V")
            .ok()
            .and_then(|value| deref(doc, value).as_dict().ok())
        {
            found.push((name.clone(), value.clone()));
        }
    }
    if let Some(kids) = field
        .get(b"Kids")
        .ok()
        .and_then(|kids| deref(doc, kids).as_array().ok())
    {
        for kid in kids {
            collect_fields(doc, kid, &name, field_type, depth + 1, visited, found);
        }
    }
}

fn unused_field_name(doc: &Document) -> String {
    let taken: HashSet<String> = form_fields(doc)
        .into_iter()
        .flatten()
        .filter_map(|field| {
            deref(doc, field)
                .as_dict()
                .and_then(|field| field.get(b"T"))
                .and_then(Object::as_str)
                .ok()
                .map(decode_text)
        })
        .collect();
    (1..)
        .map(|index| format!("Signature{index}"))
        .find(|name| !taken.contains(name))
        .unwrap_or_else(|| "Signature".into())
}

fn document_certification(doc: &Document) -> Option<i64> {
    let catalog = doc.catalog().ok()?;
    let permissions = deref(doc, catalog.get(b"Perms").ok()?).as_dict().ok()?;
    let signature = deref(doc, permissions.get(b"DocMDP").ok()?)
        .as_dict()
        .ok()?;
    certification_level(doc, signature)
}

/// The DocMDP permission of a certifying signature; a missing level means 2.
fn certification_level(doc: &Document, signature: &Dictionary) -> Option<i64> {
    let references = deref(doc, signature.get(b"Reference").ok()?)
        .as_array()
        .ok()?;
    references
        .iter()
        .filter_map(|reference| deref(doc, reference).as_dict().ok())
        .find(|reference| {
            reference
                .get(b"TransformMethod")
                .and_then(Object::as_name)
                .ok()
                == Some(b"DocMDP".as_slice())
        })
        .map(|reference| {
            reference
                .get(b"TransformParams")
                .ok()
                .and_then(|params| deref(doc, params).as_dict().ok())
                .and_then(|params| params.get(b"P").and_then(Object::as_i64).ok())
                .unwrap_or(2)
        })
}

fn optional_text(text: &str) -> Result<Option<Object>, String> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(None);
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err("Keep the reason and location under 256 characters.".into());
    }
    if text.chars().any(char::is_control) {
        return Err("The reason and location cannot contain control characters.".into());
    }
    Ok(Some(if text.is_ascii() {
        Object::string_literal(text)
    } else {
        let mut encoded = vec![0xFE, 0xFF];
        encoded.extend(text.encode_utf16().flat_map(u16::to_be_bytes));
        Object::String(encoded, StringFormat::Hexadecimal)
    }))
}

fn text_entry(dictionary: &Dictionary, key: &[u8]) -> Option<String> {
    dictionary
        .get(key)
        .and_then(Object::as_str)
        .ok()
        .map(decode_text)
}

/// PDF text strings are UTF-16BE with a byte order mark, or single-byte text otherwise.
fn decode_text(bytes: &[u8]) -> String {
    match bytes.strip_prefix(&[0xFE, 0xFF]) {
        Some(rest) => String::from_utf16_lossy(
            &rest
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
                .collect::<Vec<_>>(),
        ),
        None => bytes.iter().map(|&byte| char::from(byte)).collect(),
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Calendar fields in UTC for seconds since the Unix epoch.
fn utc_fields(seconds: u64) -> (i64, u64, u64, u64, u64, u64) {
    let days = (seconds / 86_400) as i64;
    let time = seconds % 86_400;
    // Civil-from-days conversion for the proleptic Gregorian calendar.
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_index + 2) / 5 + 1) as u64;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    } as u64;
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day, time / 3600, time % 3600 / 60, time % 60)
}

fn pdf_date(now: SystemTime) -> String {
    let seconds = now
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    let (year, month, day, hour, minute, second) = utc_fields(seconds);
    format!("D:{year:04}{month:02}{day:02}{hour:02}{minute:02}{second:02}Z")
}

fn calendar_date(seconds: u64) -> String {
    let (year, month, day, ..) = utc_fields(seconds);
    format!("{year:04}-{month:02}-{day:02}")
}

/// A freshly generated CA certificate, for tests outside this module.
#[cfg(test)]
pub(crate) fn sample_ca_certificate() -> Certificate {
    tests::issued_pair(tests::validity()).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::content::tests::page_document;
    use p12_keystore::{KeyStoreEntry, PrivateKeyChain};
    use rsa::pkcs8::EncodePrivateKey;
    use rsa::rand_core::OsRng;
    use std::str::FromStr;
    use std::time::Duration;
    use x509_cert::builder::{CertificateBuilder, Profile};
    use x509_cert::name::Name;
    use x509_cert::serial_number::SerialNumber;
    use x509_cert::spki::SubjectPublicKeyInfoOwned;
    use x509_cert::time::Validity;

    fn test_password() -> String {
        uuid::Uuid::new_v4().simple().to_string()
    }

    /// A one-page PDF with an existing text field and a referenced annotation array.
    fn pdf(modern: bool) -> Vec<u8> {
        let (mut doc, page) =
            page_document("BT /F1 12 Tf 72 720 Td (Signed page) Tj ET", dictionary! {});
        let field = doc.add_object(dictionary! {
            "Type" => "Annot", "Subtype" => "Widget", "FT" => "Tx",
            "T" => Object::string_literal("Name"), "Rect" => vec![Object::Integer(0); 4], "P" => page,
        });
        let annots = doc.add_object(vec![Object::Reference(field)]);
        doc.get_dictionary_mut(page).unwrap().set("Annots", annots);
        let root = doc.trailer.get(b"Root").unwrap().as_reference().unwrap();
        doc.get_dictionary_mut(root).unwrap().set(
            "AcroForm",
            dictionary! {"Fields" => vec![Object::Reference(field)]},
        );
        let mut bytes = Vec::new();
        if modern {
            doc.save_modern(&mut bytes).unwrap();
        } else {
            doc.save_to(&mut bytes).unwrap();
        }
        bytes
    }

    fn name() -> Name {
        Name::from_str("CN=Synthetic Signer,O=NavPDF Tests").unwrap()
    }

    fn leaf_profile() -> Profile {
        Profile::Leaf {
            issuer: name(),
            enable_key_agreement: false,
            enable_key_encipherment: false,
        }
    }

    pub(super) fn validity() -> Validity {
        Validity::from_now(Duration::from_secs(3600)).unwrap()
    }

    #[test]
    fn p256_bridge_preserves_existing_signature_and_key_encodings() {
        use rsa::signature::{Keypair, Signer};
        use x509_cert::spki::{DynSignatureAlgorithmIdentifier, SignatureBitStringEncoding};

        let key = p256::ecdsa::SigningKey::from_slice(&[7; 32]).unwrap();
        let signer = P256Signer(&key);
        let signature = signer.try_sign(b"NavPDF P-256 compatibility").unwrap();
        // Fixed outputs from p256 0.13.2, before upgrading its arithmetic dependencies.
        let expected_signature = decode_hex(b"3045022100d63af9823bcc30a9e58a18ca568645fa7d2809f5613fc350d871c244ed5a7846022053b097ff6144a3e16feadc9d38c1a2deeccf67288607163c6ce50e6b95c7024a").unwrap();
        assert_eq!(
            signature.to_bitstring().unwrap().as_bytes().unwrap(),
            expected_signature
        );
        let public_key = signer.verifying_key().to_public_key_der().unwrap();
        let expected_key = decode_hex(b"3059301306072a8648ce3d020106082a8648ce3d030107034200041e18532fd4754c02f3041d9c75ceb33b83ffd81ac7ce4fe882ccb1c98bc5896ea46c311c4e2ff40dd96a3653e6e45445d32dfe486eced75c7a90c6a18881c0a3").unwrap();
        assert_eq!(public_key.as_bytes(), expected_key);
        let algorithm = signer.signature_algorithm_identifier().unwrap();
        assert_eq!(algorithm.oid, rfc5912::ECDSA_WITH_SHA_256);
        assert!(algorithm.parameters.is_none());

        let private_key = p256::pkcs8::EncodePrivateKey::to_pkcs8_der(&key).unwrap();
        let imported = SignerKey::from_pkcs8(private_key.as_bytes()).unwrap();
        assert_eq!(imported.public_key_der().unwrap(), expected_key);
        let restored_key =
            <p256::ecdsa::VerifyingKey as p256::pkcs8::DecodePublicKey>::from_public_key_der(
                public_key.as_bytes(),
            )
            .unwrap();
        assert!(p256::ecdsa::signature::Verifier::verify(
            &restored_key,
            b"NavPDF P-256 compatibility",
            &signature.0
        )
        .is_ok());
    }

    fn p256_parts() -> (p256::ecdsa::SigningKey, Certificate) {
        use p256::elliptic_curve::Generate;
        let key = p256::ecdsa::SigningKey::generate();
        let spki =
            SubjectPublicKeyInfoOwned::from_key(P256PublicKey(*key.verifying_key())).unwrap();
        let signer = P256Signer(&key);
        let serial = SerialNumber::new(&[7]).unwrap();
        let certificate =
            CertificateBuilder::new(leaf_profile(), serial, validity(), name(), spki, &signer)
                .unwrap()
                .build::<P256Signature>()
                .unwrap();
        (key, certificate)
    }

    fn keystore(pkcs8: &[u8], certificate: &Certificate, password: &str) -> Vec<u8> {
        let chain = [p12_keystore::Certificate::from_der(&certificate.to_der().unwrap()).unwrap()];
        let mut store = KeyStore::new();
        store.add_entry(
            "signer",
            KeyStoreEntry::PrivateKeyChain(PrivateKeyChain::new(pkcs8, [1_u8], chain)),
        );
        store.writer(password).write().unwrap()
    }

    fn p256_identity() -> (Vec<u8>, String) {
        let (key, certificate) = p256_parts();
        let password = test_password();
        (
            keystore(
                p256::pkcs8::EncodePrivateKey::to_pkcs8_der(&key)
                    .unwrap()
                    .as_bytes(),
                &certificate,
                &password,
            ),
            password,
        )
    }

    /// Offsets of the `<` and just past the `>` of the only signature value.
    fn signature_value_span(bytes: &[u8]) -> (usize, usize) {
        let doc = Document::load_mem(bytes).unwrap();
        let (_, signature) = signature_fields(&doc).pop().unwrap();
        let range = signature.get(b"ByteRange").unwrap().as_array().unwrap();
        (
            range[1].as_i64().unwrap() as usize,
            range[2].as_i64().unwrap() as usize,
        )
    }

    #[test]
    fn signs_incrementally_and_verifies_the_whole_document() {
        let source = pdf(false);
        let (identity_file, password) = p256_identity();
        let identity = load_identity(&identity_file, &password, SystemTime::now()).unwrap();
        assert_eq!(identity.summary.key_type, "ECDSA P-256");
        assert!(identity.summary.subject.contains("Synthetic Signer"));
        assert!(identity.summary.self_signed);
        let request = SignRequest {
            reason: "Approved résumé".into(),
            location: "Test lab".into(),
            certification: Certification::None,
            appearance: None,
        };
        let signed = sign(&source, &identity, &request, SystemTime::now()).unwrap();
        assert!(
            signed.starts_with(&source),
            "the earlier revision is preserved byte for byte"
        );

        let report = verify(&signed).unwrap();
        assert_eq!(report.len(), 1);
        let signature = &report[0];
        assert_eq!(
            signature.status,
            SignatureStatus::Valid,
            "{}",
            signature.message
        );
        assert!(signature.covers_whole_document);
        assert_eq!(signature.field, "Signature1");
        assert_eq!(signature.reason.as_deref(), Some("Approved résumé"));
        assert_eq!(signature.sub_filter.as_deref(), Some("ETSI.CAdES.detached"));
        assert!(signature
            .signer
            .as_deref()
            .unwrap()
            .contains("Synthetic Signer"));
        assert_eq!(signature.certification, None);
        validate_signed(&signed, 1).unwrap();
        assert!(validate_signed(&signed, 2).is_err());

        let doc = Document::load_mem(&signed).unwrap();
        let form = doc
            .catalog()
            .unwrap()
            .get(b"AcroForm")
            .unwrap()
            .as_dict()
            .unwrap();
        assert_eq!(form.get(b"SigFlags").unwrap().as_i64().unwrap(), 3);
        assert_eq!(form.get(b"Fields").unwrap().as_array().unwrap().len(), 2);
        let page = *doc.get_pages().values().next().unwrap();
        let annots = doc.get_dictionary(page).unwrap().get(b"Annots").unwrap();
        assert_eq!(deref(&doc, annots).as_array().unwrap().len(), 2);
    }

    #[test]
    fn refuses_to_sign_when_startxref_does_not_name_the_cross_reference_section() {
        let source = pdf(false);
        let keyword = source
            .windows(9)
            .rposition(|window| window == b"startxref")
            .unwrap();
        let start = keyword
            + 9
            + source[keyword + 9..]
                .iter()
                .take_while(|byte| byte.is_ascii_whitespace())
                .count();
        let end = start
            + source[start..]
                .iter()
                .take_while(|byte| byte.is_ascii_digit())
                .count();
        let offset: usize = std::str::from_utf8(&source[start..end])
            .unwrap()
            .parse()
            .unwrap();
        let with_offset = |declared: usize| {
            let mut bytes = source[..start].to_vec();
            bytes.extend_from_slice(declared.to_string().as_bytes());
            bytes.extend_from_slice(&source[end..]);
            bytes
        };
        // An offset one byte early lands on the line break before `xref`. The reader accepts it
        // and records it as the section start, so an update would carry an inexact `/Prev`.
        let damaged = with_offset(offset - 1);
        assert_eq!(Document::load_mem(&damaged).unwrap().xref_start, offset - 1);
        assert!(damaged[offset - 1].is_ascii_whitespace());

        let (identity_file, password) = p256_identity();
        let identity = load_identity(&identity_file, &password, SystemTime::now()).unwrap();
        let request = SignRequest {
            reason: "Approved".into(),
            location: "Test lab".into(),
            certification: Certification::None,
            appearance: None,
        };
        let error = sign(&damaged, &identity, &request, SystemTime::now()).unwrap_err();
        assert!(error.contains("cross-reference"), "{error}");
        assert!(sign(&source, &identity, &request, SystemTime::now()).is_ok());
        assert!(sign(&pdf(true), &identity, &request, SystemTime::now()).is_ok());
    }

    #[test]
    fn reports_changes_inside_and_after_the_signed_range() {
        let (identity_file, password) = p256_identity();
        let identity = load_identity(&identity_file, &password, SystemTime::now()).unwrap();
        let signed = sign(
            &pdf(false),
            &identity,
            &SignRequest::default(),
            SystemTime::now(),
        )
        .unwrap();

        let mut appended = signed.clone();
        appended.extend_from_slice(b"\n% a later change\n");
        let report = verify(&appended).unwrap();
        assert_eq!(report[0].status, SignatureStatus::Valid);
        assert!(!report[0].covers_whole_document);
        assert!(validate_signed(&appended, 1).is_err());

        let mut tampered = signed.clone();
        let marker = find(&tampered, b"\n%").unwrap() + 2;
        tampered[marker] ^= 0x01;
        let report = verify(&tampered).unwrap();
        assert_eq!(report[0].status, SignatureStatus::Modified);
        assert!(validate_signed(&tampered, 1).is_err());

        // Corrupting the signature value itself must never verify.
        let mut corrupted = signed;
        let (start, _) = signature_value_span(&corrupted);
        corrupted[start + 1] = if corrupted[start + 1] == b'3' {
            b'2'
        } else {
            b'3'
        };
        assert_ne!(
            verify(&corrupted).unwrap()[0].status,
            SignatureStatus::Valid
        );
    }

    #[test]
    fn certification_is_limited_to_the_first_signature() {
        let (identity_file, password) = p256_identity();
        let identity = load_identity(&identity_file, &password, SystemTime::now()).unwrap();
        let now = SystemTime::now();
        let certify = |level| SignRequest {
            certification: level,
            ..SignRequest::default()
        };
        let certified = sign(
            &pdf(true),
            &identity,
            &certify(Certification::FormFilling),
            now,
        )
        .unwrap();
        assert_eq!(verify(&certified).unwrap()[0].certification, Some(2));
        let doc = Document::load_mem(&certified).unwrap();
        let permissions = doc.catalog().unwrap().get(b"Perms").unwrap();
        assert!(permissions.as_dict().unwrap().has(b"DocMDP"));
        assert!(sign(
            &certified,
            &identity,
            &certify(Certification::NoChanges),
            now
        )
        .unwrap_err()
        .contains("first signature"));

        let countersigned = sign(&certified, &identity, &SignRequest::default(), now).unwrap();
        let report = verify(&countersigned).unwrap();
        assert_eq!(report.len(), 2);
        assert_eq!(report[1].field, "Signature2");
        assert!(report
            .iter()
            .all(|signature| signature.status == SignatureStatus::Valid));
        assert!(!report[0].covers_whole_document && report[1].covers_whole_document);
        validate_signed(&countersigned, 1).unwrap();
        // The later signature is a change the form-filling certification allows.
        assert!(report[0]
            .changes
            .iter()
            .all(|change| change.kind == inspect::ChangeKind::Signatures));
        assert!(!report[0].changes.is_empty());
        assert_eq!(report[0].changes_permitted, Some(true));
        assert!(report[1].changes.is_empty());
        assert_eq!(report[1].changes_permitted, None);
        assert_eq!(
            signed_revision(&countersigned, "Signature1").unwrap(),
            certified,
            "the signed version is the file as it was certified"
        );
        assert!(signed_revision(&countersigned, "Missing").is_err());

        let locked = sign(
            &pdf(false),
            &identity,
            &certify(Certification::NoChanges),
            now,
        )
        .unwrap();
        assert!(sign(&locked, &identity, &SignRequest::default(), now)
            .unwrap_err()
            .contains("does not allow"));
    }

    #[test]
    fn refuses_wrong_passwords_invalid_dates_and_foreign_keys() {
        let (file, password) = p256_identity();
        let now = SystemTime::now();
        assert!(load_identity(&file, &test_password(), now).is_err());
        let later = now + Duration::from_secs(7200);
        assert!(load_identity(&file, &password, later)
            .err()
            .unwrap()
            .contains("expired"));
        let earlier = now - Duration::from_secs(7200);
        assert!(load_identity(&file, &password, earlier)
            .err()
            .unwrap()
            .contains("not valid yet"));

        let (_, certificate) = p256_parts();
        let (other_key, _) = p256_parts();
        let foreign = keystore(
            p256::pkcs8::EncodePrivateKey::to_pkcs8_der(&other_key)
                .unwrap()
                .as_bytes(),
            &certificate,
            &password,
        );
        assert!(load_identity(&foreign, &password, now)
            .err()
            .unwrap()
            .contains("does not belong"));
        assert!(load_identity(&[0; 16], &password, now).is_err());
        assert!(
            load_identity(&vec![0; MAX_IDENTITY_BYTES + 1], &password, now)
                .err()
                .unwrap()
                .contains("too large")
        );

        let identity = load_identity(&file, &password, now).unwrap();
        let long = SignRequest {
            reason: "x".repeat(MAX_TEXT_CHARS + 1),
            ..SignRequest::default()
        };
        assert!(sign(&pdf(false), &identity, &long, now).is_err());
    }

    #[test]
    fn signs_with_rsa_keys() {
        let private = rsa::RsaPrivateKey::new(&mut OsRng, 2048).unwrap();
        let signer = rsa::pkcs1v15::SigningKey::<Sha256>::new(private.clone());
        let spki = SubjectPublicKeyInfoOwned::from_key(rsa::RsaPublicKey::from(&private)).unwrap();
        let serial = SerialNumber::new(&[9]).unwrap();
        let certificate =
            CertificateBuilder::new(leaf_profile(), serial, validity(), name(), spki, &signer)
                .unwrap()
                .build::<rsa::pkcs1v15::Signature>()
                .unwrap();
        let password = test_password();
        let file = keystore(
            private.to_pkcs8_der().unwrap().as_bytes(),
            &certificate,
            &password,
        );
        let identity = load_identity(&file, &password, SystemTime::now()).unwrap();
        assert_eq!(identity.summary.key_type, "RSA 2048-bit");
        let signed = sign(
            &pdf(true),
            &identity,
            &SignRequest::default(),
            SystemTime::now(),
        )
        .unwrap();
        let report = verify(&signed).unwrap();
        assert_eq!(
            report[0].status,
            SignatureStatus::Valid,
            "{}",
            report[0].message
        );
        assert!(report[0].covers_whole_document);
    }

    #[test]
    fn pdf_dates_use_utc_calendar_fields() {
        assert_eq!(
            pdf_date(UNIX_EPOCH + Duration::from_secs(1_789_344_000)),
            "D:20260914000000Z"
        );
        assert_eq!(
            pdf_date(UNIX_EPOCH + Duration::from_secs(1_709_164_800 + 3_723)),
            "D:20240229010203Z"
        );
        assert_eq!(calendar_date(0), "1970-01-01");
        assert_eq!(decode_hex(b"0a 1F"), Some(vec![0x0a, 0x1f]));
        assert_eq!(decode_hex(b"zz"), None);
    }

    /// Appends an incremental update that sets objects of the signed file.
    fn amend(bytes: &[u8], change: impl FnOnce(&Document, &mut Document)) -> Vec<u8> {
        let doc = Document::load_mem(bytes).unwrap();
        let mut update = IncrementalDocument::create_from(bytes.to_vec(), doc);
        let previous = update.get_prev_documents().clone();
        change(&previous, &mut update.new_document);
        let mut output = Vec::new();
        update.save_to(&mut output).unwrap();
        output
    }

    #[test]
    fn changing_a_field_the_signature_locks_invalidates_it() {
        let mut doc = Document::with_version("1.7");
        let name = doc.add_object(dictionary! {
            "T" => Object::string_literal("Name"), "FT" => "Tx", "V" => Object::string_literal("Ada"),
        });
        let notes = doc.add_object(dictionary! {
            "T" => Object::string_literal("Notes"), "FT" => "Tx",
        });
        let signature = doc.add_object(dictionary! {
            "T" => Object::string_literal("Approval"), "FT" => "Sig",
            "V" => dictionary! { "Type" => "Sig" },
            "Lock" => dictionary! {
                "Type" => "SigFieldLock", "Action" => "Include",
                "Fields" => vec![Object::string_literal("Name")],
            },
        });
        let catalog = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "AcroForm" => dictionary! {
                "Fields" => vec![name.into(), notes.into(), signature.into()],
            },
        });
        doc.trailer.set("Root", catalog);
        let mut signed = Vec::new();
        doc.save_to(&mut signed).unwrap();
        let report = |bytes: &[u8]| {
            let mut info = SignatureInfo {
                field: "Approval".into(),
                signer: None,
                issuer: None,
                signed_at: None,
                reason: None,
                sub_filter: None,
                status: SignatureStatus::Valid,
                message: "Valid".into(),
                covers_whole_document: false,
                certification: None,
                certificates: Vec::new(),
                trust: None,
                trust_message: String::new(),
                revision_length: Some(signed.len()),
                changes: Vec::new(),
                changes_permitted: None,
            };
            describe_later_changes(bytes, &Document::load_mem(bytes).unwrap(), &mut info);
            info
        };
        let set = |id, value: &str| {
            let value = value.to_owned();
            amend(&signed, move |previous, next| {
                let mut field = previous.get_dictionary(id).unwrap().clone();
                field.set("V", Object::string_literal(value));
                next.set_object(id, field);
            })
        };
        let open = report(&set(notes, "later"));
        assert_eq!(open.status, SignatureStatus::Valid, "{}", open.message);
        let locked = report(&set(name, "Grace"));
        assert_eq!(locked.status, SignatureStatus::Invalid);
        assert!(locked.message.contains("locks") && locked.message.contains("Name"));
    }

    #[test]
    fn lists_changes_after_a_certification_and_whether_they_are_allowed() {
        let (identity_file, password) = p256_identity();
        let identity = load_identity(&identity_file, &password, SystemTime::now()).unwrap();
        let certified = sign(
            &pdf(false),
            &identity,
            &SignRequest {
                certification: Certification::FormFilling,
                ..SignRequest::default()
            },
            SystemTime::now(),
        )
        .unwrap();
        let page = |doc: &Document| *doc.get_pages().values().next().unwrap();
        let text_field = |doc: &Document| {
            let annots = doc
                .get_dictionary(page(doc))
                .unwrap()
                .get(b"Annots")
                .unwrap();
            deref(doc, annots).as_array().unwrap()[0]
                .as_reference()
                .unwrap()
        };

        let filled = amend(&certified, |previous, next| {
            let id = text_field(previous);
            let mut field = previous.get_dictionary(id).unwrap().clone();
            field.set("V", Object::string_literal("Ada"));
            next.set_object(id, field);
        });
        let report = verify(&filled).unwrap();
        assert_eq!(report[0].status, SignatureStatus::Valid);
        assert_eq!(report[0].changes.len(), 1, "{:?}", report[0].changes);
        assert_eq!(report[0].changes[0].kind, inspect::ChangeKind::FormFields);
        assert!(report[0].changes[0].description.contains("Name"));
        assert_eq!(report[0].changes_permitted, Some(true));

        let commented = amend(&certified, |previous, next| {
            let note = next.add_object(dictionary! {
                "Type" => "Annot", "Subtype" => "Text",
                "Rect" => vec![10.into(), 10.into(), 30.into(), 30.into()],
                "Contents" => Object::string_literal("Later note"),
            });
            let id = page(previous);
            let mut dictionary = previous.get_dictionary(id).unwrap().clone();
            let annots = deref(previous, dictionary.get(b"Annots").unwrap())
                .as_array()
                .unwrap()
                .iter()
                .cloned()
                .chain([Object::Reference(note)])
                .collect::<Vec<_>>();
            dictionary.set("Annots", annots);
            next.set_object(id, dictionary);
        });
        let report = verify(&commented).unwrap();
        assert!(report[0]
            .changes
            .iter()
            .any(|change| change.kind == inspect::ChangeKind::Comments
                && change.description.contains("Text comment added")));
        assert_eq!(report[0].changes_permitted, Some(false));

        let mut trailing = certified.clone();
        trailing.extend_from_slice(b"\n% unexplained bytes\n");
        let report = verify(&trailing).unwrap();
        assert_eq!(report[0].changes[0].kind, inspect::ChangeKind::Other);
        assert_eq!(report[0].changes_permitted, Some(false));
    }

    fn ca_name() -> Name {
        Name::from_str("CN=Synthetic Root,O=NavPDF Tests").unwrap()
    }

    /// A self-signed root and a leaf it issued, both P-256.
    pub(super) fn issued_pair(validity: Validity) -> (Certificate, Certificate) {
        use p256::elliptic_curve::Generate;
        let root_key = p256::ecdsa::SigningKey::generate();
        let root_signer = P256Signer(&root_key);
        let root_spki =
            SubjectPublicKeyInfoOwned::from_key(P256PublicKey(*root_key.verifying_key())).unwrap();
        let root = CertificateBuilder::new(
            Profile::Root,
            SerialNumber::new(&[1]).unwrap(),
            validity,
            ca_name(),
            root_spki,
            &root_signer,
        )
        .unwrap()
        .build::<P256Signature>()
        .unwrap();
        let leaf_key = p256::ecdsa::SigningKey::generate();
        let leaf_spki =
            SubjectPublicKeyInfoOwned::from_key(P256PublicKey(*leaf_key.verifying_key())).unwrap();
        let leaf = CertificateBuilder::new(
            Profile::Leaf {
                issuer: ca_name(),
                enable_key_agreement: false,
                enable_key_encipherment: false,
            },
            SerialNumber::new(&[2]).unwrap(),
            validity,
            name(),
            leaf_spki,
            &root_signer,
        )
        .unwrap()
        .build::<P256Signature>()
        .unwrap();
        (root, leaf)
    }

    #[test]
    fn chains_reach_trusted_certificates_and_report_breaks_and_dates() {
        let (root, leaf) = issued_pair(validity());
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let report = inspect::evaluate_chain(&leaf, &[], std::slice::from_ref(&root), now);
        assert_eq!(report.trust, TrustStatus::Trusted);
        assert_eq!(report.certificates.len(), 2);
        assert!(report.certificates[1].trusted && !report.certificates[0].trusted);
        assert!(report.certificates[1].self_signed);
        assert_eq!(report.certificates[0].serial, "02");
        assert_eq!(report.certificates[1].fingerprint.len(), 32 * 3 - 1);

        let embedded = inspect::evaluate_chain(&leaf, &[&root], &[], now);
        assert_eq!(embedded.trust, TrustStatus::NotTrusted);
        assert_eq!(embedded.certificates.len(), 2);

        let (impostor, _) = issued_pair(validity());
        let broken =
            inspect::evaluate_chain(&leaf, &[&impostor], std::slice::from_ref(&impostor), now);
        assert_eq!(broken.trust, TrustStatus::BrokenChain);

        let late = inspect::evaluate_chain(&leaf, &[], &[root], now + 7200);
        assert_eq!(late.trust, TrustStatus::NotValidAtSigning);
    }

    #[test]
    fn a_trust_list_vouches_only_through_cas_and_is_named() {
        let (root, leaf) = issued_pair(validity());
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let list = |certificates: Vec<Certificate>| TrustList {
            name: "EU trusted list".into(),
            certificates,
        };
        let listed = [list(vec![root.clone()])];
        let report = inspect::evaluate_with_lists(&leaf, &[], &[], &listed, now, true);
        assert_eq!(report.trust, TrustStatus::Trusted);
        assert!(
            report.message.contains("\"EU trusted list\""),
            "{}",
            report.message
        );
        // Without the list nothing vouches, and a list is never used for a signer whose
        // certificate does not allow signing.
        let none = inspect::evaluate_with_lists(&leaf, &[], &[], &[], now, true);
        assert_eq!(none.trust, TrustStatus::NotTrusted);
        let refused = inspect::evaluate_with_lists(&leaf, &[], &[], &listed, now, false);
        assert_eq!(refused.trust, TrustStatus::NotTrusted);
        // A list naming the signer's own certificate does not vouch for it.
        let leaf_only = [list(vec![leaf.clone()])];
        let direct = inspect::evaluate_with_lists(&leaf, &[], &[], &leaf_only, now, true);
        assert_eq!(direct.trust, TrustStatus::NotTrusted);
        // The user's own certificates come first and keep their own message.
        let own = inspect::evaluate_with_lists(
            &leaf,
            &[],
            std::slice::from_ref(&root),
            &listed,
            now,
            true,
        );
        assert_eq!(own.trust, TrustStatus::Trusted);
        assert!(!own.message.contains("trust list"));
        let late = inspect::evaluate_with_lists(&leaf, &[], &[], &listed, now + 7200, true);
        assert_eq!(late.trust, TrustStatus::NotValidAtSigning);
        assert!(late.message.contains("EU trusted list"));
        assert!(inspect::is_ca(&root) && !inspect::is_ca(&leaf));
    }

    #[test]
    fn a_trust_list_reads_concatenated_der_or_pem_and_rejects_garbage() {
        let (root, leaf) = issued_pair(validity());
        let der = [root.to_der().unwrap(), leaf.to_der().unwrap()].concat();
        assert_eq!(
            parse_certificate_list(&der).unwrap(),
            [root.clone(), leaf.clone()]
        );
        let pem = [&root, &leaf]
            .map(|certificate| {
                der::EncodePem::to_pem(certificate, der::pem::LineEnding::LF).unwrap()
            })
            .join("\n");
        assert_eq!(
            parse_certificate_list(pem.as_bytes()).unwrap(),
            [root, leaf]
        );
        assert!(parse_certificate_list(b"").is_err());
        assert!(parse_certificate_list(b"not certificates").is_err());
        assert!(parse_certificate_list(&[der.as_slice(), b"\x00\x01"].concat()).is_err());
        assert!(parse_certificate_list(format!("{pem}\nnotes").as_bytes()).is_err());
        assert!(parse_certificate_list(&vec![0; MAX_LIST_BYTES + 1]).is_err());
    }

    #[test]
    fn verification_reports_the_chain_and_trusts_chosen_certificates() {
        let (key, certificate) = p256_parts();
        let password = test_password();
        let file = keystore(
            p256::pkcs8::EncodePrivateKey::to_pkcs8_der(&key)
                .unwrap()
                .as_bytes(),
            &certificate,
            &password,
        );
        let identity = load_identity(&file, &password, SystemTime::now()).unwrap();
        let signed = sign(
            &pdf(false),
            &identity,
            &SignRequest::default(),
            SystemTime::now(),
        )
        .unwrap();
        let untrusted = &verify(&signed).unwrap()[0];
        assert_eq!(untrusted.trust, Some(TrustStatus::NotTrusted));
        assert_eq!(untrusted.certificates.len(), 1);
        let wanted = untrusted.certificates[0].fingerprint.clone();
        let trusted = &verify_with(&signed, std::slice::from_ref(&certificate)).unwrap()[0];
        assert_eq!(trusted.trust, Some(TrustStatus::Trusted));
        assert_eq!(trusted.status, SignatureStatus::Valid);
        let der = embedded_certificate(&signed, &wanted).unwrap();
        assert_eq!(der, certificate.to_der().unwrap());
        assert!(embedded_certificate(&signed, "00").is_err());

        let pem = der::EncodePem::to_pem(&certificate, der::pem::LineEnding::LF).unwrap();
        let with_text = format!("Exported certificate\n{pem}\ntrailing notes");
        assert_eq!(
            parse_certificate(with_text.as_bytes()).unwrap(),
            certificate
        );
        assert_eq!(parse_certificate(&der).unwrap(), certificate);
        assert!(parse_certificate(b"not a certificate").is_err());
        assert!(parse_certificate(&vec![0; MAX_CERTIFICATE_BYTES + 1]).is_err());
    }

    #[test]
    fn draws_a_visible_appearance_on_the_chosen_page() {
        let (identity_file, password) = p256_identity();
        let identity = load_identity(&identity_file, &password, SystemTime::now()).unwrap();
        let request = SignRequest {
            reason: "Approved (final)".into(),
            appearance: Some(SignatureAppearance {
                page: 1,
                corner: Corner::TopLeft,
            }),
            ..SignRequest::default()
        };
        let signed = sign(&pdf(false), &identity, &request, SystemTime::now()).unwrap();
        assert_eq!(verify(&signed).unwrap()[0].status, SignatureStatus::Valid);
        let doc = Document::load_mem(&signed).unwrap();
        let page = *doc.get_pages().values().next().unwrap();
        let annots = doc.get_dictionary(page).unwrap().get(b"Annots").unwrap();
        let widget = deref(&doc, annots).as_array().unwrap()[1]
            .as_reference()
            .unwrap();
        let widget = doc.get_dictionary(widget).unwrap();
        let rect: Vec<f32> = widget
            .get(b"Rect")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_float().unwrap())
            .collect();
        assert!(rect[2] > rect[0] && rect[3] > rect[1], "{rect:?}");
        let normal = widget
            .get(b"AP")
            .unwrap()
            .as_dict()
            .unwrap()
            .get(b"N")
            .unwrap()
            .as_reference()
            .unwrap();
        let stream = doc.get_object(normal).unwrap().as_stream().unwrap();
        let text = String::from_utf8_lossy(&stream.content).into_owned();
        assert!(
            text.contains("Digitally signed by Synthetic Signer"),
            "{text}"
        );
        assert!(text.contains("Reason: Approved \\(final\\)"), "{text}");

        let missing = SignRequest {
            appearance: Some(SignatureAppearance {
                page: 2,
                corner: Corner::BottomRight,
            }),
            ..SignRequest::default()
        };
        assert!(sign(&pdf(false), &identity, &missing, SystemTime::now())
            .unwrap_err()
            .contains("does not exist"));
    }

    #[test]
    fn reads_pdf_dates_with_time_zones() {
        assert_eq!(
            inspect::parse_pdf_date("D:20260914000000Z"),
            Some(1_789_344_000)
        );
        assert_eq!(
            inspect::parse_pdf_date("D:20260914020000+02'00'"),
            Some(1_789_344_000)
        );
        assert_eq!(
            inspect::parse_pdf_date("D:20260913200000-04'00"),
            Some(1_789_344_000)
        );
        assert_eq!(inspect::parse_pdf_date("D:2026"), Some(1_767_225_600));
        assert_eq!(inspect::parse_pdf_date("D:20261340"), None);
        assert_eq!(inspect::parse_pdf_date("yesterday"), None);
    }
}
