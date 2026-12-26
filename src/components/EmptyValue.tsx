/**
 * Stands in for a value that isn't there (a table cell, a stat). Sighted users see a quiet
 * hyphen; screen readers get `label` instead of a punctuation mark they may skip or read as
 * "dash". Inside a sentence or a formatted string, write "n/a" instead.
 */
export function EmptyValue({ label = "None" }: { label?: string }) {
  return (
    <>
      <span aria-hidden="true">-</span>
      <span className="sr-only">{label}</span>
    </>
  );
}
