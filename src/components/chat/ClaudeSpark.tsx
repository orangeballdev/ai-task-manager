// The assistant's mark: a small radiating spark, drawn inline (no external asset).
export function ClaudeSpark({ className = "size-5" }: { className?: string }) {
  const rays = Array.from({ length: 8 }, (_, i) => i * 45);
  return (
    <svg viewBox="0 0 24 24" className={`${className} text-[#d97757]`} aria-hidden="true" fill="currentColor">
      {rays.map((deg) => (
        <rect key={deg} x="11" y="2" width="2" height="8.5" rx="1" transform={`rotate(${deg} 12 12)`} />
      ))}
    </svg>
  );
}
