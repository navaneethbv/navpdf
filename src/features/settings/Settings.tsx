import { Settings as SettingsIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Dialog } from "../../components/Dialog";
import { useWorkspace } from "../../stores/workspace";
import { savePreferences } from "../../services/native";
import { MAX_RECENT_LIMIT, type Preferences } from "../../types/document";
import { applyTheme, colorPalettes } from "../../services/theme";
import { CustomColors } from "./CustomColors";
import { contrastRatio, PAGE_COLOR_LABELS, pageColorsFor } from "../viewer/page-colors";
export function Settings() {
  const initial = useWorkspace((s) => s.local.preferences),
    set = useWorkspace((s) => s.set);
  const [preferences, setPreferences] = useState<Preferences>(initial),
    [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  const savePending = useRef(false);
  const { theme, lightPalette, darkPalette, lightOverrides, darkOverrides } = preferences;
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      applyTheme(theme, media.matches, {
        lightPalette,
        darkPalette,
        lightOverrides,
        darkOverrides,
      });
    };
    apply();
    media.addEventListener("change", apply);
    return () => {
      media.removeEventListener("change", apply);
    };
  }, [theme, lightPalette, darkPalette, lightOverrides, darkOverrides]);
  useEffect(
    () => () => {
      applyTheme(
        useWorkspace.getState().local.preferences.theme,
        window.matchMedia("(prefers-color-scheme: dark)").matches,
        useWorkspace.getState().local.preferences,
      );
    },
    [],
  );
  const replaced = pageColorsFor(preferences);
  const ratio = replaced ? contrastRatio(replaced.foreground, replaced.background) : 21;
  const lowContrast = ratio < 4.5 ? ratio.toFixed(1) : null;
  const patch = (value: Partial<Preferences>) => {
    setPreferences({ ...preferences, ...value });
  };
  const close = () => {
    if (!savePending.current) set({ settingsOpen: false });
  };
  return (
    <Dialog title="Settings" icon={<SettingsIcon size={18} />} onClose={close} busy={saving}>
      <form
        className="settings-form"
        aria-busy={saving}
        onSubmit={async (e) => {
          e.preventDefault();
          if (savePending.current) return;
          savePending.current = true;
          setSaving(true);
          setError("");
          try {
            const committed = { ...preferences, networkAccess: false };
            await savePreferences(committed);
            const local = useWorkspace.getState().local;
            set({
              local: {
                ...local,
                preferences: committed,
                recents: committed.recentFiles ? local.recents.slice(0, committed.recentLimit) : [],
              },
              settingsOpen: false,
              layout: committed.layout,
            });
          } catch (err) {
            setError(String(err));
          } finally {
            savePending.current = false;
            setSaving(false);
          }
        }}
      >
        <fieldset className="settings-fields" disabled={saving} aria-label="Preferences">
          <h3>Appearance</h3>
          <label htmlFor="settings-theme">
            Theme{" "}
            <select
              id="settings-theme"
              value={preferences.theme}
              onChange={(e) => {
                patch({ theme: e.target.value as Preferences["theme"] });
              }}
            >
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
            <span className="field-hint">
              System follows the macOS appearance. Light and dark keep NavPDF consistent regardless
              of the system setting.
            </span>
          </label>
          <div className="form-columns">
            <label>
              Light palette{" "}
              <select
                value={preferences.lightPalette}
                onChange={(e) => {
                  patch({ lightPalette: e.target.value as Preferences["lightPalette"] });
                }}
              >
                {colorPalettes.map((palette) => (
                  <option key={palette.value} value={palette.value}>
                    {palette.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Dark palette{" "}
              <select
                value={preferences.darkPalette}
                onChange={(e) => {
                  patch({ darkPalette: e.target.value as Preferences["darkPalette"] });
                }}
              >
                {colorPalettes.map((palette) => (
                  <option key={palette.value} value={palette.value}>
                    {palette.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="muted">
            Save settings to make these palettes your defaults. Each mode remembers its own colors.
            Switch Theme to preview either palette. PDF pages keep their original colors.
          </p>
          <details className="custom-color-settings">
            <summary>Custom background and accent colors</summary>
            <p className="muted">
              Overrides apply on top of the selected palette. Text colors adjust for readability.
            </p>
            <CustomColors
              mode="Light"
              value={lightOverrides}
              onChange={(value) => {
                patch({ lightOverrides: value });
              }}
            />
            <CustomColors
              mode="Dark"
              value={darkOverrides}
              onChange={(value) => {
                patch({ darkOverrides: value });
              }}
            />
          </details>
          <h3>PDF viewing</h3>
          <div className="form-columns">
            <label>
              Default zoom{" "}
              <select
                value={preferences.defaultZoom}
                onChange={(e) => {
                  patch({ defaultZoom: e.target.value });
                }}
              >
                <option value="page-fit">Fit page</option>
                <option value="page-width">Fit width</option>
                <option value="1">100%</option>
                <option value="1.5">150%</option>
                <option value="2">200%</option>
              </select>
            </label>
            <label>
              Page layout{" "}
              <select
                value={preferences.layout}
                onChange={(e) => {
                  patch({ layout: e.target.value as Preferences["layout"] });
                }}
              >
                <option value="continuous">Continuous</option>
                <option value="single">Single page</option>
                <option value="spread">Two pages</option>
              </select>
            </label>
          </div>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.rememberPage}
              onChange={(e) => {
                patch({ rememberPage: e.target.checked });
              }}
            />{" "}
            Remember last page
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.restoreLastView}
              onChange={(e) => {
                patch({ restoreLastView: e.target.checked });
              }}
            />{" "}
            Restore each file's last page, zoom and layout when it opens again
          </label>
          <label>
            Page colours{" "}
            <select
              value={preferences.pageColors}
              onChange={(e) => {
                patch({ pageColors: e.target.value as Preferences["pageColors"] });
              }}
            >
              {(Object.keys(PAGE_COLOR_LABELS) as Preferences["pageColors"][]).map((scheme) => (
                <option key={scheme} value={scheme}>
                  {PAGE_COLOR_LABELS[scheme]}
                </option>
              ))}
            </select>
          </label>
          {preferences.pageColors === "custom" && (
            <div className="form-columns">
              <label>
                Text colour{" "}
                <input
                  type="color"
                  value={preferences.pageForeground}
                  onChange={(e) => {
                    patch({ pageForeground: e.target.value });
                  }}
                />
              </label>
              <label>
                Page colour{" "}
                <input
                  type="color"
                  value={preferences.pageBackground}
                  onChange={(e) => {
                    patch({ pageBackground: e.target.value });
                  }}
                />
              </label>
            </div>
          )}
          {lowContrast && (
            <output className="muted contrast-warning">
              These colours have a contrast ratio of {lowContrast}:1; 4.5:1 or more is easier to
              read.
            </output>
          )}
          <p className="muted">
            Page colours change only how pages look on screen, not the document. Images keep their
            colours.
          </p>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.showRulers}
              onChange={(e) => {
                patch({ showRulers: e.target.checked });
              }}
            />{" "}
            Show rulers along the top and left of the pages
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.showPageBoxes}
              onChange={(e) => {
                patch({ showPageBoxes: e.target.checked });
              }}
            />{" "}
            Outline art (red), trim (green) and bleed (blue) boxes that pages set
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.showFormReminder}
              onChange={(e) => {
                patch({ showFormReminder: e.target.checked });
              }}
            />{" "}
            Remind me when a document has fields to fill in
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.presentEscapeEnds}
              onChange={(e) => {
                patch({ presentEscapeEnds: e.target.checked });
              }}
            />{" "}
            Escape ends a presentation (Command-L or Control-L always does)
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.reloadChangedFiles}
              onChange={(e) => {
                patch({ reloadChangedFiles: e.target.checked });
              }}
            />{" "}
            Reload a document when another app changes its file
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.reopenSession}
              onChange={(e) => {
                patch({ reopenSession: e.target.checked });
              }}
            />{" "}
            Reopen documents from the last session at startup
          </label>
          <h3>General & privacy</h3>
          <label>
            Default save behavior{" "}
            <select
              value={preferences.saveBehavior}
              onChange={(e) => {
                patch({ saveBehavior: e.target.value as Preferences["saveBehavior"] });
              }}
            >
              <option value="ask">Ask before replacing a file</option>
              <option value="save-as">Always save a copy</option>
            </select>
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.confirmOnDelete}
              onChange={(e) => {
                patch({ confirmOnDelete: e.target.checked });
              }}
            />{" "}
            Confirm before deleting pages or annotations
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.autosave}
              onChange={(e) => {
                patch({ autosave: e.target.checked });
              }}
            />{" "}
            Autosave recovery for unencrypted PDFs
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.recentFiles}
              onChange={(e) => {
                patch({ recentFiles: e.target.checked });
              }}
            />{" "}
            Keep recent document history
          </label>
          <label>
            Recent files to keep{" "}
            <input
              type="number"
              min={0}
              max={MAX_RECENT_LIMIT}
              step={1}
              disabled={!preferences.recentFiles}
              value={preferences.recentLimit}
              onChange={(e) => {
                const value = Math.round(Number(e.target.value));
                if (Number.isFinite(value))
                  patch({ recentLimit: Math.min(MAX_RECENT_LIMIT, Math.max(0, value)) });
              }}
            />
          </label>
          <label className="check-label">
            <input type="checkbox" checked={false} disabled /> Allow network access
          </label>
          <p className="muted">Network access is disabled by the application policy.</p>
          <h3>Getting started</h3>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.showStartupTips}
              onChange={(e) => {
                patch({ showStartupTips: e.target.checked });
              }}
            />{" "}
            Show tips when NavPDF starts
          </label>
          <p className="muted">
            Revisit the tour or browse tips from Help and tips in the title bar.
          </p>
          <h3>Editing</h3>
          <div className="form-columns">
            <label>
              Default annotation color{" "}
              <input
                type="color"
                value={preferences.annotationColor}
                onChange={(e) => {
                  patch({ annotationColor: e.target.value });
                }}
              />
            </label>
            <label>
              Default stroke width{" "}
              <input
                type="number"
                min={1}
                max={20}
                step={1}
                value={preferences.annotationStrokeWidth}
                onChange={(e) => {
                  patch({
                    annotationStrokeWidth: Math.max(1, Math.min(20, Number(e.target.value))),
                  });
                }}
              />
            </label>
          </div>
          <label className="check-label">
            <input
              type="checkbox"
              checked={preferences.keepAnnotationTool}
              onChange={(e) => {
                patch({ keepAnnotationTool: e.target.checked });
              }}
            />{" "}
            Keep drawing tools selected after each shape
          </label>
          <h3>OCR</h3>
          <label>
            Recognition engine{" "}
            <select
              value={preferences.ocrEngine}
              onChange={(e) => {
                patch({ ocrEngine: e.target.value as Preferences["ocrEngine"] });
              }}
            >
              <option value="system">Built in (Apple Vision)</option>
              <option value="tesseract">Tesseract installed on this computer</option>
            </select>
          </label>
          {preferences.ocrEngine === "tesseract" && (
            <div className="form-columns">
              <label>
                Tesseract program{" "}
                <input
                  value={preferences.tesseractPath}
                  placeholder="Found on the search path"
                  maxLength={4096}
                  onChange={(e) => {
                    patch({ tesseractPath: e.target.value });
                  }}
                />
              </label>
              <label>
                Tesseract languages{" "}
                <input
                  value={preferences.tesseractLanguage}
                  maxLength={64}
                  pattern="[a-z]{3}(_[a-z]+)?(\+[a-z]{3}(_[a-z]+)?)*"
                  onChange={(e) => {
                    patch({ tesseractLanguage: e.target.value.trim() });
                  }}
                />
              </label>
              <p className="muted">
                NavPDF runs the program you installed for each page, with a private copy of the page
                image and no network access of its own. It downloads nothing; install Tesseract and
                its language data yourself. Give the program&apos;s full path, or leave it empty to
                use the one on the search path.
              </p>
            </div>
          )}
          <div className="form-columns">
            <label>
              Default language{" "}
              <input
                value={preferences.ocrLanguage}
                onChange={(e) => {
                  patch({ ocrLanguage: e.target.value });
                }}
                maxLength={16}
              />
            </label>
            <label>
              Default page scope{" "}
              <select
                value={preferences.ocrScope}
                onChange={(e) => {
                  patch({ ocrScope: e.target.value as Preferences["ocrScope"] });
                }}
              >
                <option value="current">Current page</option>
                <option value="all">All pages</option>
              </select>
            </label>
          </div>
        </fieldset>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={close} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={saving}>
            {saving ? "Saving settings…" : "Save settings"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
