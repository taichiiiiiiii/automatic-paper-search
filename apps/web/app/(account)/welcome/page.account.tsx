import type { Metadata } from "next";
import { WelcomeScreen } from "../../../components/account/welcome";

export const metadata: Metadata = { title: "はじめての確認 | PaperPilot" };

export default function Page() {
  return <WelcomeScreen />;
}
