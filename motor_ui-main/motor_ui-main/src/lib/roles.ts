export type Role = "member" | "analyst" | "assessor" | "siu" | "admin" | "repair_shop" | "actuary";

export const ROLES: Role[] = ["member", "analyst", "assessor", "siu", "admin", "repair_shop", "actuary"];

export const ROLE_LABEL: Record<Role, string> = {
  member: "Member",
  analyst: "Claims analyst",
  assessor: "Assessor",
  siu: "SIU investigator",
  admin: "Administrator",
  repair_shop: "Repair shop",
  actuary: "Reserving actuary",
};

/** Where each portal's sign-in page lives. */
export const ROLE_LOGIN: Record<Role, string> = {
  member: "/member/login",
  analyst: "/analyst/login",
  assessor: "/assessor/login",
  siu: "/siu/login",
  admin: "/admin/login",
  repair_shop: "/repair-shop/login",
  actuary: "/actuary/login",
};

/** Landing page after sign-in (and where a wrong-role user is sent back to). */
export const ROLE_HOME: Record<Role, string> = {
  member: "/member/dashboard",
  analyst: "/analyst/dashboard",
  assessor: "/assessor/dashboard",
  siu: "/siu/messages",
  admin: "/admin/dashboard",
  repair_shop: "/repair-shop/dashboard",
  actuary: "/actuary/reserving",
};

export const CHANGE_PASSWORD_PATH = "/change-password";
