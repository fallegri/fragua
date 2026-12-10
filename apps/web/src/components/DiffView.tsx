interface Line {
  type: " " | "-" | "+";
  text: string;
  a?: number;
  b?: number;
}

export function DiffView({ before, after }: { before: string; after: string }) {
  const lines = diffLines(before, after);
  return (
    <pre className="diff">
      {lines.map((line, i) => (
        <div key={i} className={`diff-line ${line.type === "+" ? "add" : line.type === "-" ? "del" : ""}`}>
          <span className="ln">{line.a ?? ""}</span>
          <span className="ln">{line.b ?? ""}</span>
          <span className="mark">{line.type === " " ? " " : line.type}</span>
          <span className="txt">{line.text || " "}</span>
        </div>
      ))}
    </pre>
  );
}

function diffLines(before: string, after: string): Line[] {
  const a = before.split("\n");
  const b = after.split("\n");

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const out: Line[] = [];
  const contextStart = Math.max(0, start - 3);
  for (let i = contextStart; i < start; i++) {
    out.push({ type: " ", text: a[i]!, a: i + 1, b: i + 1 });
  }
  const removed = a.slice(start, endA + 1).slice(0, 400);
  const added = b.slice(start, endB + 1).slice(0, 400);
  removed.forEach((text, i) => out.push({ type: "-", text, a: start + i + 1 }));
  added.forEach((text, i) => out.push({ type: "+", text, b: start + i + 1 }));
  if (endA - start + 1 > 400 || endB - start + 1 > 400) {
    out.push({ type: " ", text: "… (diff truncado)" });
  }
  for (let i = endA + 1; i <= Math.min(a.length - 1, endA + 3); i++) {
    const shifted = i - endA - 1;
    out.push({ type: " ", text: a[i]!, a: i + 1, b: endB + 1 + shifted + 1 });
  }
  return out;
}
