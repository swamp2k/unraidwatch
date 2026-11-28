export interface Replacement {
  find: string;
  replace: string;
}

export function applyReplacements(
  content: string,
  replacements: Replacement[],
): { ok: true; content: string } | { ok: false; error: string } {
  let next = content;
  for (const r of replacements) {
    if (!r.find) return { ok: false, error: 'Replacement "find" string cannot be empty.' };
    const first = next.indexOf(r.find);
    if (first === -1) {
      return { ok: false, error: `Target snippet not found: ${r.find.slice(0, 60)}` };
    }
    if (next.indexOf(r.find, first + r.find.length) !== -1) {
      return { ok: false, error: `Target snippet matched multiple times: ${r.find.slice(0, 60)}` };
    }
    next = next.slice(0, first) + r.replace + next.slice(first + r.find.length);
  }
  return { ok: true, content: next };
}

export function generateUnifiedDiff(filePath: string, before: string, after: string): string {
  if (before === after) return `--- ${filePath}\n+++ ${filePath}\n(no changes)`;

  const a = before.split('\n');
  const b = after.split('\n');
  const m = a.length;
  const n = b.length;

  // Guard against huge files blowing up LCS memory
  if (m * n > 400_000) {
    return `--- ${filePath}\n+++ ${filePath}\n@@ -1,${m} +1,${n} @@\n(File too large for line-by-line diff; ${m} lines -> ${n} lines)`;
  }

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }

  type Op = { type: ' ' | '-' | '+'; line: string; oldLine: number; newLine: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  let oldLn = 1;
  let newLn = 1;

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i]!, oldLine: oldLn++, newLine: newLn++ });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: '-', line: a[i]!, oldLine: oldLn++, newLine: newLn });
      i++;
    } else {
      ops.push({ type: '+', line: b[j]!, oldLine: oldLn, newLine: newLn++ });
      j++;
    }
  }
  while (i < m) ops.push({ type: '-', line: a[i++]!, oldLine: oldLn++, newLine: newLn });
  while (j < n) ops.push({ type: '+', line: b[j++]!, oldLine: oldLn, newLine: newLn++ });

  const CONTEXT = 3;
  const changedIndices = ops
    .map((op, idx) => (op.type !== ' ' ? idx : -1))
    .filter((idx) => idx !== -1);

  if (changedIndices.length === 0) return `--- ${filePath}\n+++ ${filePath}\n(no changes)`;

  const hunks: string[] = [`--- ${filePath}`, `+++ ${filePath}`];
  let idx = 0;
  while (idx < changedIndices.length) {
    const start = Math.max(0, changedIndices[idx]! - CONTEXT);
    let end = Math.min(ops.length - 1, changedIndices[idx]! + CONTEXT);
    while (idx + 1 < changedIndices.length && changedIndices[idx + 1]! - CONTEXT <= end + 1) {
      idx++;
      end = Math.min(ops.length - 1, changedIndices[idx]! + CONTEXT);
    }

    const slice = ops.slice(start, end + 1);
    const oldStart = slice[0]!.oldLine;
    const newStart = slice[0]!.newLine;
    const oldCount = slice.filter(o => o.type !== '+').length;
    const newCount = slice.filter(o => o.type !== '-').length;

    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of slice) {
      hunks.push(`${o.type}${o.line}`);
    }
    idx++;
  }

  return hunks.join('\n');
}
