import type { Metadata } from "next";
import { LoginScreen } from "../../../components/account/login";

export const metadata: Metadata = { title: "ログイン | PaperPilot" };

export default function Page() {
  return <LoginScreen />;
}
