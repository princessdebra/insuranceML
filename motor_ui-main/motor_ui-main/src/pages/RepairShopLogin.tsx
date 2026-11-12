import PortalLoginCard from "@/components/auth/PortalLoginCard";

export default function RepairShopLogin() {
  return (
    <PortalLoginCard role="repair_shop" icon="build" title="Repair Shop Portal" maxWidth="max-w-xl"
      subtitle="Sign in with your workshop ID to see inspection requests and message the claims team."
      idLabel="Workshop ID" idPlaceholder="e.g. SHP001" />
  );
}
