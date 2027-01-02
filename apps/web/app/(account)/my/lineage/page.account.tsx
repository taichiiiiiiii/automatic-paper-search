import type { Metadata } from "next";
import { LineageScreen } from "../../../../components/account/lineage";

export const metadata: Metadata = { title: "家系図 | PaperPilot" };

export default function Page() {
  return <LineageScreen />;
}
