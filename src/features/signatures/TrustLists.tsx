import { useEffect, useState } from "react";
import { importTrustList, removeTrustList, trustLists } from "../../services/engine";
import type { TrustListSummary } from "../../types/engine";

/**
 * Trust lists loaded on this device, such as a national or EU list exported as certificate files.
 * A listed certificate vouches for a signature only through a chain of certificate authorities;
 * `onChange` runs after a list is loaded or removed so signatures are checked again.
 */
export function TrustLists({
  onChange,
  onProblem,
}: Readonly<{ onChange: () => void; onProblem: (message: string) => void }>) {
  const [lists, setLists] = useState<TrustListSummary[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    trustLists()
      .then((result) => {
        if (current) setLists(result);
      })
      .catch((error: unknown) => {
        if (current) onProblem(String(error));
      });
    return () => {
      current = false;
    };
  }, [onProblem]);

  const run = async (action: () => Promise<TrustListSummary[] | null>) => {
    setBusy(true);
    try {
      const result = await action();
      if (result) {
        setLists(result);
        onChange();
      }
    } catch (error) {
      onProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  if (!lists) return null;
  return (
    <details className="setting-group trust-lists">
      <summary className="setting-title">Trust lists ({lists.length})</summary>
      <p className="field-hint">
        Load a certificate file exported from a trust list, such as a national or EU list, as PEM or
        DER. A signature is trusted through a list only when certificate authorities link its
        certificate to a listed one. NavPDF does not download or update lists, and does not check
        their signatures or service status.
      </p>
      {lists.length === 0 && <p className="field-hint">No trust lists are loaded.</p>}
      <ul className="trust-list-items">
        {lists.map((list) => (
          <li key={list.name}>
            <span>
              {list.name} ({list.certificates}{" "}
              {list.certificates === 1 ? "certificate" : "certificates"})
            </span>
            <button
              type="button"
              className="button-secondary"
              disabled={busy}
              aria-label={`Remove trust list ${list.name}`}
              onClick={() => void run(() => removeTrustList(list.name))}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="button-secondary"
        disabled={busy}
        onClick={() => void run(importTrustList)}
      >
        Load Trust List File…
      </button>
    </details>
  );
}
