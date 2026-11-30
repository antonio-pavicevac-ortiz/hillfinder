"use client";

interface Props {
  onOpen: () => void;
}

export default function QuickActionsTrigger({ onOpen }: Props) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="
        touch-manipulation
        px-6 py-2
        bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900
        rounded-full
        border border-emerald-600/40
        shadow-md
        text-white
        font-semibold
        transition-colors
      "
    >
      ↑ Quick Actions
    </button>
  );
}
