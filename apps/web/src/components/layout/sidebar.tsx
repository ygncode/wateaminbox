import type * as React from "react";
import { cn } from "@/lib/utils";

export interface SidebarProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
}

export function Sidebar({ className, children, ...props }: SidebarProps) {
  return (
    <aside
      className={cn(
        "flex h-full flex-col border-e border-line bg-surface",
        // Width is controlled by the responsive layout or desktop resize handle.
        "w-full",
        // Mobile: full width, no border
        "max-md:border-e-0",
        className,
      )}
      {...props}
    >
      {children}
    </aside>
  );
}
