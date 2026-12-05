//! Field locks (FieldMDP): a signature can lock some or all form fields, through the `/Lock`
//! dictionary of its signature field or FieldMDP references in its value. Both are read from the
//! signed revision, so a lock added later cannot make an earlier signature fail. A listed name
//! also covers the fields below it.

use super::{decode_text, deref, Document};
use lopdf::{Dictionary, Object};
use std::collections::{BTreeMap, HashSet};

/// The deepest field tree followed.
const MAX_DEPTH: usize = 32;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Lock {
    All,
    Include(Vec<String>),
    Exclude(Vec<String>),
}

impl Lock {
    fn from_dictionary(doc: &Document, dictionary: &Dictionary) -> Result<Lock, ()> {
        let action = dictionary
            .get(b"Action")
            .and_then(Object::as_name)
            .map_err(|_| ())?;
        let fields = || -> Result<Vec<String>, ()> {
            deref(doc, dictionary.get(b"Fields").map_err(|_| ())?)
                .as_array()
                .map_err(|_| ())?
                .iter()
                .map(|name| deref(doc, name).as_str().map(decode_text).map_err(|_| ()))
                .collect()
        };
        match action {
            b"All" => Ok(Lock::All),
            b"Include" => Ok(Lock::Include(fields()?)),
            b"Exclude" => Ok(Lock::Exclude(fields()?)),
            _ => Err(()),
        }
    }
}

/// Whether `name` is `listed` or a field below it.
fn under(name: &str, listed: &str) -> bool {
    name == listed
        || name
            .strip_prefix(listed)
            .is_some_and(|rest| rest.starts_with('.'))
}

/// Whether any of `locks` covers the field `name`.
pub fn is_locked(name: &str, locks: &[Lock]) -> bool {
    locks.iter().any(|lock| match lock {
        Lock::All => true,
        Lock::Include(fields) => fields.iter().any(|listed| under(name, listed)),
        Lock::Exclude(fields) => !fields.iter().any(|listed| under(name, listed)),
    })
}

/// Fields by fully qualified name: their dictionary, whether they are signature fields, a print
/// of their value and a print of their widgets' entries.
type Fields = BTreeMap<String, (Dictionary, bool, String)>;

fn fields(doc: &Document) -> Fields {
    let mut found = Fields::new();
    let Some(list) = doc
        .catalog()
        .ok()
        .and_then(|catalog| catalog.get(b"AcroForm").ok())
        .and_then(|form| deref(doc, form).as_dict().ok())
        .and_then(|form| form.get(b"Fields").ok())
        .and_then(|fields| deref(doc, fields).as_array().ok())
    else {
        return found;
    };
    let mut stack: Vec<(&Object, String, bool, usize)> = list
        .iter()
        .map(|field| (field, String::new(), false, 0))
        .collect();
    let mut seen = HashSet::new();
    while let Some((object, parent, parent_signature, depth)) = stack.pop() {
        if depth > MAX_DEPTH || object.as_reference().is_ok_and(|id| !seen.insert(id)) {
            continue;
        }
        let Ok(field) = deref(doc, object).as_dict() else {
            continue;
        };
        let partial = field.get(b"T").and_then(Object::as_str).map(decode_text);
        let Ok(partial) = partial else {
            // A widget kid: its entries belong to the parent field's look.
            if let Some(entry) = found.get_mut(&parent) {
                entry.2.push_str(&format!("{field:?}"));
            }
            continue;
        };
        let name = if parent.is_empty() {
            partial
        } else {
            format!("{parent}.{partial}")
        };
        let signature = match field.get(b"FT").and_then(Object::as_name) {
            Ok(kind) => kind == b"Sig",
            Err(_) => parent_signature,
        };
        let value = field
            .get(b"V")
            .map(|value| format!("{:?}", deref(doc, value)))
            .unwrap_or_default();
        let mut look = format!("{value}|");
        if field.has(b"Rect") {
            look.push_str(&format!("{field:?}"));
        }
        found.insert(name.clone(), (field.clone(), signature, look));
        if let Ok(kids) = field.get(b"Kids").map(|kids| deref(doc, kids)) {
            if let Ok(kids) = kids.as_array() {
                stack.extend(
                    kids.iter()
                        .map(|kid| (kid, name.clone(), signature, depth + 1)),
                );
            }
        }
    }
    found
}

/// The locks a signature sets, read from its field and value in the signed revision. `None`
/// when it sets none; an error when a lock is present but cannot be read.
pub fn signature_locks(signed: &Document, field: &str) -> Result<Option<Vec<Lock>>, ()> {
    let all = fields(signed);
    let Some((dictionary, true, _)) = all.get(field) else {
        return Ok(None);
    };
    let mut locks = Vec::new();
    if let Ok(lock) = dictionary.get(b"Lock") {
        let lock = deref(signed, lock).as_dict().map_err(|_| ())?;
        locks.push(Lock::from_dictionary(signed, lock)?);
    }
    let value = dictionary
        .get(b"V")
        .ok()
        .and_then(|value| deref(signed, value).as_dict().ok());
    let references = value
        .and_then(|value| value.get(b"Reference").ok())
        .map(|references| deref(signed, references).as_array().map_err(|_| ()))
        .transpose()?;
    for reference in references.into_iter().flatten() {
        let reference = deref(signed, reference).as_dict().map_err(|_| ())?;
        if reference
            .get(b"TransformMethod")
            .and_then(Object::as_name)
            .ok()
            != Some(b"FieldMDP".as_slice())
        {
            continue;
        }
        let params = deref(signed, reference.get(b"TransformParams").map_err(|_| ())?)
            .as_dict()
            .map_err(|_| ())?;
        locks.push(Lock::from_dictionary(signed, params)?);
    }
    Ok((!locks.is_empty()).then_some(locks))
}

/// Locked fields whose value or widgets changed after signing, or that were removed. Signature
/// fields are left out: signing another field is not a change to the form.
pub fn locked_changes(signed: &Document, current: &Document, locks: &[Lock]) -> Vec<String> {
    let (before, after) = (fields(signed), fields(current));
    before
        .iter()
        .filter(|(name, (_, signature, _))| !signature && is_locked(name, locks))
        .filter(|(name, (_, _, look))| after.get(*name).map(|(_, _, now)| now) != Some(look))
        .map(|(name, _)| name.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::dictionary;

    /// A document with a text field "contact.name", a field "notes" and a signature field
    /// "approval" whose lock and value references are given.
    fn form(
        name: &str,
        notes: &str,
        lock: Option<Dictionary>,
        reference: Option<Dictionary>,
    ) -> Document {
        let mut doc = Document::with_version("1.7");
        let name_field = doc.add_object(dictionary! {
            "T" => Object::string_literal("name"), "FT" => "Tx", "V" => Object::string_literal(name),
            "Rect" => vec![0.into(), 0.into(), 10.into(), 10.into()],
        });
        let contact = doc.add_object(dictionary! {
            "T" => Object::string_literal("contact"), "Kids" => vec![name_field.into()],
        });
        let notes = doc.add_object(dictionary! {
            "T" => Object::string_literal("notes"), "FT" => "Tx", "V" => Object::string_literal(notes),
        });
        let mut value = dictionary! { "Type" => "Sig" };
        if let Some(reference) = reference {
            value.set("Reference", vec![Object::Dictionary(reference)]);
        }
        let mut signature = dictionary! {
            "T" => Object::string_literal("approval"), "FT" => "Sig", "V" => value,
        };
        if let Some(lock) = lock {
            signature.set("Lock", lock);
        }
        let signature = doc.add_object(signature);
        let catalog = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "AcroForm" => dictionary! {
                "Fields" => vec![contact.into(), notes.into(), signature.into()],
            },
        });
        doc.trailer.set("Root", catalog);
        doc
    }

    fn lock(action: &str, fields: &[&str]) -> Dictionary {
        dictionary! {
            "Type" => "SigFieldLock", "Action" => action,
            "Fields" => fields.iter().map(|f| Object::string_literal(*f)).collect::<Vec<_>>(),
        }
    }

    #[test]
    fn a_listed_name_covers_the_fields_below_it() {
        let include = [Lock::Include(vec!["contact".into()])];
        assert!(is_locked("contact.name", &include));
        assert!(is_locked("contact", &include));
        assert!(!is_locked("contacts", &include));
        assert!(!is_locked("notes", &include));
        let exclude = [Lock::Exclude(vec!["notes".into()])];
        assert!(is_locked("contact.name", &exclude));
        assert!(!is_locked("notes", &exclude));
        assert!(is_locked("anything", &[Lock::All]));
        assert!(!is_locked("anything", &[]));
    }

    #[test]
    fn changing_a_field_the_signature_locks_is_found() {
        let signed = form("Ada", "", Some(lock("Include", &["contact"])), None);
        let locks = signature_locks(&signed, "approval").unwrap().unwrap();
        assert_eq!(locks, [Lock::Include(vec!["contact".into()])]);
        // Filling a field the lock leaves open is fine.
        let notes = form("Ada", "later", None, None);
        assert!(locked_changes(&signed, &notes, &locks).is_empty());
        let renamed = form("Grace", "", None, None);
        assert_eq!(locked_changes(&signed, &renamed, &locks), ["contact.name"]);
    }

    #[test]
    fn exclude_locks_every_field_it_does_not_name() {
        let signed = form("Ada", "", Some(lock("Exclude", &["notes"])), None);
        let locks = signature_locks(&signed, "approval").unwrap().unwrap();
        assert!(locked_changes(&signed, &form("Ada", "free", None, None), &locks).is_empty());
        assert_eq!(
            locked_changes(&signed, &form("Bob", "", None, None), &locks),
            ["contact.name"]
        );
    }

    #[test]
    fn a_fieldmdp_reference_in_the_value_locks_fields() {
        let reference = dictionary! {
            "Type" => "SigRef", "TransformMethod" => "FieldMDP",
            "TransformParams" => dictionary! { "Type" => "TransformParams", "Action" => "All", "V" => "1.2" },
        };
        let signed = form("Ada", "", None, Some(reference));
        let locks = signature_locks(&signed, "approval").unwrap().unwrap();
        assert_eq!(locks, [Lock::All]);
        assert_eq!(
            locked_changes(&signed, &form("Ada", "changed", None, None), &locks),
            ["notes"]
        );
    }

    #[test]
    fn no_lock_is_none_and_an_unreadable_lock_is_an_error() {
        let signed = form("Ada", "", None, None);
        assert_eq!(signature_locks(&signed, "approval"), Ok(None));
        assert_eq!(signature_locks(&signed, "missing"), Ok(None));
        let odd = form(
            "Ada",
            "",
            Some(dictionary! { "Action" => "Sometimes" }),
            None,
        );
        assert!(signature_locks(&odd, "approval").is_err());
        let no_fields = form("Ada", "", Some(dictionary! { "Action" => "Include" }), None);
        assert!(signature_locks(&no_fields, "approval").is_err());
    }
}
