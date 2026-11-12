import PortalLoginCard from "@/components/auth/PortalLoginCard";

export default function ActuaryLogin() {
  return (
    <PortalLoginCard role="actuary" icon="account_balance" title="Reserving & actuarial"
      subtitle="Sign in with your reserving ID to set IBNR selections, assumptions and inflation indices."
      idLabel="Reserving ID" idPlaceholder="e.g. ACT001" />
  );
}
