"use client";

interface Props {
  onOpen: () => void;
}

// The bar behind it blurs the map, so a see-through button reads as frosted glass without a
// second blur
export default function QuickActionsTrigger({ onOpen }: Props) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="
        touch-manipulation
        px-6 py-2
        bg-white/50 hover:bg-white/60 active:bg-white/70
        dark:bg-slate-800/55 dark:hover:bg-slate-800/65 dark:active:bg-slate-800/75
        rounded-full
        border border-white/70 dark:border-white/20
        shadow-[0_4px_14px_rgba(0,0,0,0.12),inset_0_1px_0_rgba(255,255,255,0.6)]
        dark:shadow-[0_4px_14px_rgba(0,0,0,0.3),inset_0_1px_0_rgba(255,255,255,0.12)]
        text-slate-800 dark:text-slate-100
        font-medium
        transition-colors
      "
    >
      ↑ Quick Actions
    </button>
  );
}
