import PortalLoginCard from "@/components/auth/PortalLoginCard";

export default function SiuLogin() {
  return (
    <PortalLoginCard role="siu" icon="policy" title="Special Investigations Unit" subtitle="Sign in with your SIU ID to see claims escalated to the unit."
      idLabel="SIU ID" idPlaceholder="e.g. SIU001" />
  );
}
