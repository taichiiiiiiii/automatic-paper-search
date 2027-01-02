import type { Metadata } from "next";
import { AccountScreen } from "../../../components/account/account";

export const metadata: Metadata = { title: "アカウント | PaperPilot" };

export default function Page() {
  return <AccountScreen />;
}
