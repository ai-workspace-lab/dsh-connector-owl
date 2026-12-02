export const OWL_STATUS_CARD_CSS = `
.owl-status-card {
  --owl-bg: var(--xw-surface-primary, #ffffff);
  --owl-surface-muted: var(--xw-surface-secondary, #f4f6fa);
  --owl-border: var(--xw-border-subtle, #e4e8f0);
  --owl-text: var(--xw-text-primary, #111827);
  --owl-text-muted: var(--xw-text-secondary, #6b7280);
  --owl-accent: var(--xw-accent-primary, #0b57d0);
  --owl-accent-hover: #0946ab;
  --owl-accent-fg: #ffffff;
  --owl-pill-ok-bg: rgba(16, 185, 129, 0.12);
  --owl-pill-ok-fg: #047857;
  --owl-pill-warn-bg: rgba(245, 158, 11, 0.14);
  --owl-pill-warn-fg: #b45309;
  --owl-pill-muted-bg: rgba(107, 114, 128, 0.12);
  --owl-pill-muted-fg: #4b5563;
  --owl-error-bg: rgba(220, 38, 38, 0.08);
  --owl-error-border: rgba(220, 38, 38, 0.25);
  --owl-error-fg: #b91c1c;
  --owl-ok-bg: rgba(16, 185, 129, 0.08);
  --owl-ok-border: rgba(16, 185, 129, 0.25);
  --owl-ok-fg: #047857;

  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--owl-border);
  border-radius: 14px;
  background: var(--owl-bg);
  color: var(--owl-text);
  font-size: 13px;
  line-height: 1.5;
  box-sizing: border-box;
}

body[data-ds-dark-theme] .owl-status-card {
  --owl-bg: var(--xw-surface-primary, #1b2030);
  --owl-surface-muted: var(--xw-surface-secondary, #22293b);
  --owl-border: var(--xw-border-subtle, #2b3347);
  --owl-text: var(--xw-text-primary, #f3f4f6);
  --owl-text-muted: var(--xw-text-secondary, #9ca3af);
  --owl-accent: var(--xw-accent-primary, #4b8fe8);
  --owl-accent-hover: #609ff0;
  --owl-accent-fg: #ffffff;
  --owl-pill-ok-bg: rgba(16, 185, 129, 0.18);
  --owl-pill-ok-fg: #34d399;
  --owl-pill-warn-bg: rgba(245, 158, 11, 0.18);
  --owl-pill-warn-fg: #fbbf24;
  --owl-pill-muted-bg: rgba(156, 163, 175, 0.16);
  --owl-pill-muted-fg: #d1d5db;
  --owl-error-bg: rgba(248, 113, 113, 0.12);
  --owl-error-border: rgba(248, 113, 113, 0.3);
  --owl-error-fg: #fca5a5;
  --owl-ok-bg: rgba(52, 211, 153, 0.12);
  --owl-ok-border: rgba(52, 211, 153, 0.28);
  --owl-ok-fg: #6ee7b7;
}

.owl-card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.owl-card-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.owl-card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--owl-text);
}

.owl-card-pkg {
  font-size: 11px;
  color: var(--owl-text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  word-break: break-all;
}

.owl-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  background: var(--owl-pill-muted-bg);
  color: var(--owl-pill-muted-fg);
}

.owl-pill[data-tone='success'] {
  background: var(--owl-pill-ok-bg);
  color: var(--owl-pill-ok-fg);
}

.owl-pill[data-tone='warning'] {
  background: var(--owl-pill-warn-bg);
  color: var(--owl-pill-warn-fg);
}

.owl-pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
  flex-shrink: 0;
}

.owl-meta-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--owl-surface-muted);
  border: 1px solid var(--owl-border);
}

.owl-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.owl-meta-label {
  font-size: 12px;
  color: var(--owl-text-muted);
  flex-shrink: 0;
}

.owl-meta-value {
  font-size: 12px;
  font-weight: 500;
  color: var(--owl-text);
  text-align: right;
  word-break: break-all;
}

.owl-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--owl-bg);
  border: 1px solid var(--owl-border);
  color: var(--owl-text);
}

.owl-notice {
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.4;
  word-break: break-word;
}

.owl-notice[data-kind='error'] {
  background: var(--owl-error-bg);
  border: 1px solid var(--owl-error-border);
  color: var(--owl-error-fg);
}

.owl-notice[data-kind='success'] {
  background: var(--owl-ok-bg);
  border: 1px solid var(--owl-ok-border);
  color: var(--owl-ok-fg);
}

.owl-notice[data-kind='warning'] {
  background: var(--owl-pill-warn-bg);
  border: 1px solid rgba(245, 158, 11, 0.28);
  color: var(--owl-pill-warn-fg);
}

.owl-config-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 10px;
  background: var(--owl-surface-muted);
  border: 1px solid var(--owl-border);
}

.owl-config-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}

.owl-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.owl-field-full {
  grid-column: 1 / -1;
}

.owl-field-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--owl-text-muted);
}

.owl-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 9px;
  border-radius: 7px;
  border: 1px solid var(--owl-border);
  background: var(--owl-bg);
  color: var(--owl-text);
  font: inherit;
  font-size: 12px;
}

.owl-input:focus {
  outline: 2px solid var(--owl-accent);
  outline-offset: -1px;
}

.owl-token-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.owl-help-box {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px dashed var(--owl-border);
  background: var(--owl-bg);
  font-size: 11.5px;
  color: var(--owl-text-muted);
  line-height: 1.5;
}

.owl-help-box p {
  margin: 0 0 4px 0;
}

.owl-help-box p:last-child {
  margin-bottom: 0;
}

.owl-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.owl-btn {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--owl-border);
  background: var(--owl-surface-muted);
  color: var(--owl-text);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: opacity 0.15s ease, background 0.15s ease;
}

.owl-btn:hover:not(:disabled) {
  opacity: 0.9;
}

.owl-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.owl-btn-primary {
  border-color: transparent;
  background: var(--owl-accent);
  color: var(--owl-accent-fg);
}

.owl-btn-primary:hover:not(:disabled) {
  background: var(--owl-accent-hover);
  opacity: 1;
}
`
