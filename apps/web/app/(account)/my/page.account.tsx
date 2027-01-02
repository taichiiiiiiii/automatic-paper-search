import type { Metadata } from "next";
import { MyScreen } from "../../../components/account/my";

export const metadata: Metadata = { title: "自分の家系図 | PaperPilot" };

export default function Page() {
  return <MyScreen />;
}
