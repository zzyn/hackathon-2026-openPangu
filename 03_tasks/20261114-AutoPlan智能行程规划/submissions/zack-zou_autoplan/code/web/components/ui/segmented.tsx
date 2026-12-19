"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

/** 分段选择器（单选） */
function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  className,
  size = "default",
}: {
  value: T;
  options: { value: T; label: React.ReactNode; icon?: React.ReactNode }[];
  onChange: (v: T) => void;
  className?: string;
  size?: "default" | "sm";
}) {
  return (
    <div role="radiogroup" className={cn("inline-flex w-full rounded-lg bg-muted p-0.5", className)}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            "flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md font-medium whitespace-nowrap text-muted-foreground transition-all hover:text-foreground [&_svg]:size-3.5",
            size === "sm" ? "h-7 px-2 text-xs" : "h-8 px-2.5 text-[13px]",
            o.value === value && "bg-background text-foreground shadow-sm dark:bg-input/50",
          )}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export { Segmented };
