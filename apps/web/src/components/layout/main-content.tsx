import type * as React from "react";
import { cn } from "@/lib/utils";
import { MAIN_CONTENT_ROOT_CLASS } from "./main-content-layout";

export { MAIN_CONTENT_ROOT_CLASS };

export interface MainContentProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
}

export function MainContent({
  className,
  children,
  ...props
}: MainContentProps) {
  return (
    <main className={cn(MAIN_CONTENT_ROOT_CLASS, className)} {...props}>
      {children}
    </main>
  );
}
