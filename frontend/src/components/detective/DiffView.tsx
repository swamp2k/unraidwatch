import { useState } from 'react';
import { Copy, Check } from 'lucide-react';

export function DiffView({ content, isShell = false }: { content: string; isShell?: boolean }) {
  const [copied, setCopied] = useState(false);

  function copy() {
    void navigator.clipboard.writeText(content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  const lines = content.split('\n');

  return (
    <div style={{ position: 'relative', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
      <button
        type="button"
        className="btn-ghost"
        onClick={copy}
        style={{
          position: 'absolute', top: 6, right: 6, padding: '3px 8px',
          fontSize: 11, display: 'flex', alignItems: 'center', gap: 4, zIndex: 2,
          background: 'var(--bg-card)',
        }}
        title="Copy"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        {copied ? 'Copied' : 'Copy'}
      </button>
      <div style={{
        fontFamily: 'monospace', fontSize: 11.5, lineHeight: 1.55,
        padding: '10px 12px', overflowX: 'auto', maxHeight: 280, overflowY: 'auto',
      }}>
        {isShell ? (
          <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--text)' }}>{content}</div>
        ) : (
          lines.map((line, i) => {
            let color = 'var(--text-muted)';
            let bg = 'transparent';
            if (line.startsWith('+') && !line.startsWith('+++')) {
              color = 'var(--success)';
              bg = 'rgba(34, 197, 94, 0.08)';
            } else if (line.startsWith('-') && !line.startsWith('---')) {
              color = 'var(--danger)';
              bg = 'rgba(239, 68, 68, 0.08)';
            } else if (line.startsWith('@@')) {
              color = 'var(--accent)';
            }
            return (
              <div key={i} style={{ color, background: bg, whiteSpace: 'pre', padding: '0 4px', borderRadius: 2 }}>
                {line || ' '}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
