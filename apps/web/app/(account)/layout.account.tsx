import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AccountShell } from "../../components/account/shell";

/**
 * Account screens (design 58 PR 6, #1196). The `.account.tsx` extension is a
 * route only when next.config.ts is built with PAPERPILOT_ACCOUNT_SCREENS=1;
 * the published site is built without it.
 */
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AccountLayout({ children }: { children: ReactNode }) {
  return <AccountShell>{children}</AccountShell>;
}
