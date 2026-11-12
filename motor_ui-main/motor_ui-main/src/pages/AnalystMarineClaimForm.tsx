import { ReactNode, useState } from "react";
import { Link } from "react-router-dom";
import AnalystLayout from "@/layouts/AnalystLayout";
import {
  searchMembers, MemberSearchResult,
  getMemberPolicies,
  checkCoverage,
  createClaim,
  submitMemberClaim,
  uploadDocument,
  uploadTrackingData,
  extractClaimForm,
  notifyMemberToAddPhotos,
} from "@/lib/api";
import { getSessionId } from "@/lib/session";

/**
 * Analyst intake for Marine Hull, Marine Cargo, and Goods in Transit claims
 * -- the "OM analyst claim form" channel the demo runbook's M01-M03 cases
 * use. Unlike AnalystClaimFormUpload.tsx (Motor's separate upload->review->
 * submit wizard), this page does direct structured entry AND doubles as the
 * OCR-prefill target: an "Upload Physical Claim Form" panel at the top runs
 * the matching document_ocr.py schema (marine_hull_claim_form /
 * marine_cargo_claim_form / goods_in_transit_claim_form) and prefills the
 * same fields below, which the analyst then reviews/corrects before
 * submitting -- one field schema per claim type, not a duplicate review UI
 * per type. Manual entry (no upload) still works exactly as before for
 * phone/email-reported losses that never had a paper form.
 */

type MarineClaimType = "marine_hull" | "marine_cargo" | "goods_in_transit";

const CLAIM_TYPE_META: Record<MarineClaimType, { label: string; icon: string; lossTypes: string[] }> = {
  marine_hull: {
    label: "Marine Hull",
    icon: "sailing",
    lossTypes: ["Collision", "Contact with fixed object (quay, jetty, pier)", "Grounding or stranding", "Machinery damage", "Fire", "Storm damage", "Heavy weather and contact damage"],
  },
  marine_cargo: {
    label: "Marine Cargo",
    icon: "inventory_2",
    lossTypes: ["Water damage", "Shortage or non-delivery", "Breakage", "Temperature damage", "Theft", "General average"],
  },
  goods_in_transit: {
    label: "Goods in Transit",
    icon: "local_shipping",
    lossTypes: ["Collision or overturning", "Theft or hijacking", "Shortage", "Wet damage", "Loading or unloading damage", "Temperature damage"],
  },
};

// Same option vocabularies as MarineClaimChatbot.tsx -- marine_physics_engine.py
// and git_rollover_engine.py string-match against these exact values (e.g.
// sea_state ceilings, tide-vs-depth checks), so this form has to speak the
// same vocabulary the member-facing intake already does.
const HEADINGS = ["North", "North-East", "East", "South-East", "South", "South-West", "West", "North-West"];
const SEA_STATES = ["Calm", "Slight", "Moderate", "Rough", "Very rough / storm"];
const TIDE_STATES = ["Rising", "Falling", "High", "Low", "Unknown"];
const IMPACT_POINTS = ["Bow", "Stern", "Port side", "Starboard side", "Amidships", "Unknown"];
const DAMAGE_LOCATIONS = ["Above waterline", "Below waterline", "Both", "Unknown"];
const ROAD_CONDITIONS = ["N/A", "Dry", "Wet", "Poor / potholed", "Under construction"];
const OVERTURN_CAUSES = ["N/A", "Swerved to avoid something", "Brake failure", "Tyre burst", "Overtaking", "Lost control on a bend", "Other"];

type DocumentTypeValue =
  | "marine_hull_claim_form" | "marine_cargo_claim_form" | "goods_in_transit_claim_form"
  | "invoice" | "packing_list" | "bill_of_lading" | "delivery_note" | "survey_report" | "master_statement" | "police_abstract" | "other";

// The physical claim form itself is its own document type (per-claim-type
// field schema in document_ocr.py -- see extractClaimForm/claim-form/extract),
// distinct from the supporting evidence documents below it, so uploading the
// original paper form here gets properly structured OCR instead of falling
// into "other".
const CLAIM_FORM_DOC_TYPE: Record<MarineClaimType, DocumentTypeValue> = {
  marine_hull: "marine_hull_claim_form",
  marine_cargo: "marine_cargo_claim_form",
  goods_in_transit: "goods_in_transit_claim_form",
};

const BASE_DOCUMENT_TYPES: { value: DocumentTypeValue; label: string }[] = [
  { value: "invoice", label: "Invoice" },
  { value: "packing_list", label: "Packing List" },
  { value: "bill_of_lading", label: "Bill of Lading" },
  { value: "delivery_note", label: "Delivery / Gate / Weighbridge Record" },
  { value: "survey_report", label: "Survey Report" },
  { value: "master_statement", label: "Master's Statement" },
  { value: "police_abstract", label: "Police Abstract" },
  { value: "other", label: "Other" },
];

// For looking up a label for an already-staged doc regardless of which
// claim type was selected when it was staged.
const ALL_DOCUMENT_TYPES: { value: DocumentTypeValue; label: string }[] = [
  { value: "marine_hull_claim_form", label: "Claim Form (original)" },
  { value: "marine_cargo_claim_form", label: "Claim Form (original)" },
  { value: "goods_in_transit_claim_form", label: "Claim Form (original)" },
  ...BASE_DOCUMENT_TYPES,
];

function documentTypesFor(claimType: MarineClaimType): { value: DocumentTypeValue; label: string }[] {
  return [{ value: CLAIM_FORM_DOC_TYPE[claimType], label: "Claim Form (original)" }, ...BASE_DOCUMENT_TYPES];
}

type StagedDoc = { file: File; documentType: DocumentTypeValue };

export default function AnalystMarineClaimForm() {
  const analystId = getSessionId("analyst") || "";

  const [claimType, setClaimType] = useState<MarineClaimType>("marine_cargo");

  // Member/policy matching -- same convention as AnalystClaimFormUpload.tsx:
  // only an existing member with an existing policy can have a claim filed.
  const [memberQuery, setMemberQuery] = useState("");
  const [memberResults, setMemberResults] = useState<MemberSearchResult[]>([]);
  const [hasSearchedMembers, setHasSearchedMembers] = useState(false);
  const [searchingMembers, setSearchingMembers] = useState(false);
  const [selectedMember, setSelectedMember] = useState<MemberSearchResult | null>(null);
  const [policies, setPolicies] = useState<any[]>([]);
  const [selectedPolicyId, setSelectedPolicyId] = useState("");

  // Loss details
  const [incidentDate, setIncidentDate] = useState("");
  const [incidentLocation, setIncidentLocation] = useState("");
  const [lossType, setLossType] = useState("");
  const [narrative, setNarrative] = useState("");
  const [estimatedValue, setEstimatedValue] = useState("");

  // Type-specific fields -- these flow into structured_details, which the
  // business rules engine reads directly (BR-SUB-003, BR-LOC-004,
  // BR-SEC-006, BR-GIT-011 all key off these). Not narrative text: a
  // narrative mention doesn't reliably parse back into an exact vessel ID
  // or vehicle registration, so these are their own fields.
  const [vesselId, setVesselId] = useState("");
  const [navigationZone, setNavigationZone] = useState("");
  const [shipmentId, setShipmentId] = useState("");
  const [vehicleReg, setVehicleReg] = useState("");
  const [driverName, setDriverName] = useState("");
  const [transporterName, setTransporterName] = useState("");

  // Physics-relevant fields -- same structured_details keys and option
  // vocabularies as MarineClaimChatbot.tsx (the member self-service flow),
  // because marine_physics_engine.py / git_rollover_engine.py read these
  // exact keys off structured_details to actually run a reconstruction.
  // This analyst form previously collected none of them (and never sent
  // loss_type either), so every claim filed through it got no physics
  // opinion at all regardless of how much the OCR panel above extracted --
  // the destination fields simply didn't exist.
  const [vesselSpeedKnots, setVesselSpeedKnots] = useState("");
  const [vesselHeading, setVesselHeading] = useState("");
  const [seaState, setSeaState] = useState("");
  const [otherVesselInvolved, setOtherVesselInvolved] = useState<"Yes" | "No" | "">("");
  const [otherVesselDetails, setOtherVesselDetails] = useState("");
  const [otherVesselSpeedKnots, setOtherVesselSpeedKnots] = useState("");
  const [otherVesselHeading, setOtherVesselHeading] = useState("");
  const [pointOfImpact, setPointOfImpact] = useState("");
  const [waterDepthM, setWaterDepthM] = useState("");
  const [tideState, setTideState] = useState("");
  const [damageLocation, setDamageLocation] = useState("");

  const [vehicleSpeedKmh, setVehicleSpeedKmh] = useState("");
  const [roadConditions, setRoadConditions] = useState("");
  const [otherVehicleInvolvedGit, setOtherVehicleInvolvedGit] = useState<"Yes" | "No" | "">("");
  const [overturnCause, setOverturnCause] = useState("");

  const [stagedDocs, setStagedDocs] = useState<StagedDoc[]>([]);
  const [pendingDocType, setPendingDocType] = useState<DocumentTypeValue>("invoice");

  // AIS/GPS (Hull) or telematics (GIT) evidence -- Cargo temperature logs
  // reuse the same "telematics" upload slot with a different data_type
  // label, since all three are just "a CSV/log file", not images.
  const [stagedTracking, setStagedTracking] = useState<File | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [createdClaimId, setCreatedClaimId] = useState("");
  const [notifySent, setNotifySent] = useState(false);
  const [notifyReason, setNotifyReason] = useState("");

  // Upload & auto-extract the physical claim form -- optional; prefills the
  // Loss Details fields below rather than opening a separate review screen,
  // since this page already IS the review/edit screen for all three types.
  const [ocrFiles, setOcrFiles] = useState<File[]>([]);
  const [extracting, setExtracting] = useState(false);
  const [ocrError, setOcrError] = useState("");
  const [ocrExtracted, setOcrExtracted] = useState(false);
  const [ocrConfidence, setOcrConfidence] = useState(0);
  const [ocrQualityNotes, setOcrQualityNotes] = useState("");
  const [ocrAppearsGenuine, setOcrAppearsGenuine] = useState<boolean | null>(null);

  const runMemberSearch = async (q: string) => {
    if (!q.trim()) return;
    setSearchingMembers(true);
    setHasSearchedMembers(true);
    try {
      const res = await searchMembers(q.trim());
      setMemberResults(res.results || []);
    } catch {
      setMemberResults([]);
    } finally {
      setSearchingMembers(false);
    }
  };

  const selectMember = async (m: MemberSearchResult) => {
    setSelectedMember(m);
    setPolicies([]);
    setSelectedPolicyId("");
    try {
      const res = await getMemberPolicies(m.member_id);
      const list = res.data || [];
      setPolicies(list);
      // Prefer a policy matching the selected claim type, since a member
      // can hold several policies (e.g. Motor and Marine Cargo both).
      const match = list.find((p: any) => p.policy_type === claimType);
      setSelectedPolicyId((match || list[0])?.policy_id || "");
    } catch {
      setPolicies([]);
    }
  };

  const addStagedDoc = (file: File) => {
    setStagedDocs((prev) => [...prev, { file, documentType: pendingDocType }]);
  };

  // Best-effort field mapping per claim type -- only fields the real paper
  // forms actually carry get prefilled (see document_ocr.py's three
  // marine schemas); anything the form doesn't ask for (e.g. GIT's vehicle
  // registration, which isn't a fill-in field on that form) is left for the
  // analyst to enter, same discipline as Motor's wizard leaving
  // "Not on the form -- enter if known" for its own gaps.
  const applyOcrFields = (f: Record<string, any>) => {
    // The vision model is told to return incident dates as YYYY-MM-DD but
    // doesn't reliably comply -- confirmed live: a real form's "12/09/2026"
    // (printed day-first, the South African/Kenyan convention these paper
    // forms use) came back verbatim instead of normalized, and a naive
    // slice(0,10) into the ISO-shaped <input type="datetime-local"> just
    // silently renders blank on anything that isn't already YYYY-MM-DD.
    // Parse defensively here instead of trusting the model's own claimed
    // format. `time` (e.g. Hull's separate "02:30 pm" field) is folded in
    // when present, day-first is assumed for ambiguous D/M/Y strings.
    const toDateTimeLocal = (dateVal: any, timeVal?: any): string => {
      if (!dateVal) return "";
      const s = String(dateVal).trim();
      let y = "", mo = "", d = "";
      let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (m) { y = m[1]; mo = m[2].padStart(2, "0"); d = m[3].padStart(2, "0"); }
      else {
        m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
        if (m) { d = m[1].padStart(2, "0"); mo = m[2].padStart(2, "0"); y = m[3]; }
      }
      if (!y) return "";
      let hh = "00", mm = "00";
      const ts = timeVal ? String(timeVal).trim() : "";
      const tm = ts.match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i);
      if (tm) {
        let h = parseInt(tm[1], 10);
        const ampm = tm[3]?.toLowerCase();
        if (ampm === "pm" && h < 12) h += 12;
        if (ampm === "am" && h === 12) h = 0;
        hh = String(h).padStart(2, "0");
        mm = tm[2];
      }
      return `${y}-${mo}-${d}T${hh}:${mm}`;
    };

    // Amount fields come back as "R 85,000.00" / "R525,000.00" etc, not a
    // bare number -- <input type="number"> silently rejects that and shows
    // blank rather than erroring, which is exactly what looked like a
    // missing extraction. Strip everything but digits and a decimal point.
    const toPlainNumber = (v: any): string => {
      if (v == null) return "";
      const digits = String(v).replace(/[^0-9.]/g, "");
      return digits || "";
    };

    // A value the model returns has to actually be one of the dropdown's
    // real options to be worth prefilling. It rarely returns the bare
    // option even when told to -- confirmed live: "Strong south-westerly
    // wind gust implies 'Rough'" instead of just "Rough" -- so this checks
    // whether a known option appears anywhere in the response, not just
    // whether the whole response equals one. Picks the longest matching
    // option when several substring-match (e.g. "North-East" over "North"
    // for a response mentioning "north-east"), so a more specific option
    // never loses to a shorter one it happens to contain.
    const pickFromList = (value: any, options: string[]): string => {
      if (!value) return "";
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
      const v = norm(String(value));
      const matches = options.filter((o) => v.includes(norm(o)));
      if (matches.length === 0) return "";
      return matches.reduce((best, o) => (norm(o).length > norm(best).length ? o : best));
    };

    if (claimType === "marine_hull") {
      setIncidentDate(toDateTimeLocal(f.incident_date, f.incident_time));
      setIncidentLocation(f.incident_location || "");
      // The form's own words for "where did loss occur" -- the same text
      // that gets checked against the policy's navigation zone, now via a
      // keyword-overlap match (BR-LOC-004) rather than requiring an exact
      // string match, so a specific place name is fine here.
      setNavigationZone(f.incident_location || "");
      setEstimatedValue(toPlainNumber(f.estimated_cost_of_repairs));
      setNarrative([
        f.loss_narrative && `How it happened: ${f.loss_narrative}`,
        f.diagram_description && `Diagram shows: ${f.diagram_description}`,
        f.steps_taken_to_minimise_loss && `Steps taken to minimise loss: ${f.steps_taken_to_minimise_loss}`,
        f.other_vessel_damage_description && `Other vessel damage: ${f.other_vessel_damage_description}`,
      ].filter(Boolean).join("\n\n"));

      setLossType(pickFromList(f.inferred_loss_type, CLAIM_TYPE_META.marine_hull.lossTypes));
      setVesselSpeedKnots(toPlainNumber(f.vessel_speed_at_incident));
      // Sea state, heading, point of impact, and damage location aren't
      // literal checkboxes on this form -- they're the model's own reading
      // of the free narrative/diagram, validated against the real dropdown
      // options above. Still an interpretation, not a stated fact, so it
      // stays fully editable -- just a starting point instead of blank.
      setSeaState(pickFromList(f.inferred_sea_state, SEA_STATES));
      setVesselHeading(pickFromList(f.inferred_vessel_heading, HEADINGS));
      setPointOfImpact(pickFromList(f.inferred_point_of_impact, IMPACT_POINTS));
      setDamageLocation(pickFromList(f.inferred_damage_location, DAMAGE_LOCATIONS));

      const thirdPartyFields = [f.other_vessel_owner_name, f.other_vessel_name, f.other_vessel_reg_no, f.other_vessel_make];
      const hasThirdParty = thirdPartyFields.some((v) => v && String(v).trim().toUpperCase() !== "N/A");
      setOtherVesselInvolved(hasThirdParty ? "Yes" : "No");
      if (hasThirdParty) {
        setOtherVesselDetails([
          f.other_vessel_name && `Vessel: ${f.other_vessel_name}`,
          f.other_vessel_make && `Make: ${f.other_vessel_make}`,
          f.other_vessel_reg_no && `Reg. no: ${f.other_vessel_reg_no}`,
          f.other_vessel_owner_name && `Owner: ${f.other_vessel_owner_name}`,
          f.other_vessel_insurer && `Insurer: ${f.other_vessel_insurer}`,
        ].filter(Boolean).join(", "));
      }
    } else if (claimType === "marine_cargo") {
      setIncidentDate(toDateTimeLocal(f.incident_date));
      setIncidentLocation(f.loss_address || f.place_of_arrival || "");
      setEstimatedValue(toPlainNumber(f.total_claim_amount ?? f.value_of_goods));
      setNarrative([
        f.damage_description && `Damage: ${f.damage_description}`,
        f.cause_of_loss && `Cause of loss: ${f.cause_of_loss}`,
        f.type_and_extent_of_loss && `Type/extent of loss: ${f.type_and_extent_of_loss}`,
        f.loss_narrative && f.loss_narrative,
      ].filter(Boolean).join("\n\n"));
      setShipmentId(f.consignment_note_no || "");
      setLossType(pickFromList(f.inferred_loss_type, CLAIM_TYPE_META.marine_cargo.lossTypes));
    } else if (claimType === "goods_in_transit") {
      setIncidentDate(toDateTimeLocal(f.incident_date, f.incident_time));
      // The GIT form has no "where did the loss occur" field at all -- the
      // dispatch address is the closest thing on it, but it's where the
      // journey STARTED, not necessarily where the loss happened (that's
      // often mid-route, e.g. "staged at secure rest stop" in the
      // narrative). Prefilled as a starting point the analyst should
      // correct against the actual narrative, not left blank forcing a
      // guess from nothing.
      setIncidentLocation(f.dispatch_address || "");
      setEstimatedValue(toPlainNumber(f.total_claim_value));
      setNarrative(f.loss_narrative || "");
      setLossType(pickFromList(f.inferred_loss_type, CLAIM_TYPE_META.goods_in_transit.lossTypes));

      // GIT's form has no vehicle-speed/road-condition/overturn-cause
      // fields at all (it's a cargo-loss form, not a road-accident report)
      // -- only "another vehicle involved" is inferable, from whether that
      // section was filled in.
      const hasOtherVehicle = [f.other_vehicle_owner_name, f.other_vehicle_insurer_name].some((v) => v && String(v).trim().toUpperCase() !== "N/A");
      setOtherVehicleInvolvedGit(hasOtherVehicle ? "Yes" : "No");
    }
    setMemberQuery(f.insured_name || "");
  };

  const handleExtractForm = async () => {
    if (ocrFiles.length === 0) return;
    setExtracting(true);
    setOcrError("");
    try {
      const res = await extractClaimForm(ocrFiles, analystId, claimType);
      if (!res.success) {
        setOcrError(res.detail || "Couldn't read this form -- try clearer, well-lit photos of each page.");
        return;
      }
      const fields = (res.parsed_fields || {}) as Record<string, any>;
      setOcrConfidence(res.extraction_confidence);
      setOcrQualityNotes(res.quality_notes || "");
      setOcrAppearsGenuine(res.document_appears_genuine);
      setOcrExtracted(true);

      applyOcrFields(fields);

      // Stage the original page photos as evidence -- uploaded alongside
      // everything else on submit, same as a manually-added document.
      setStagedDocs((prev) => [...prev, ...ocrFiles.map((file) => ({ file, documentType: CLAIM_FORM_DOC_TYPE[claimType] }))]);
      setOcrFiles([]);

      if (fields.insured_name) runMemberSearch(fields.insured_name);
    } catch {
      setOcrError("Extraction failed -- check the connection and try again.");
    } finally {
      setExtracting(false);
    }
  };

  const buildStructuredDetails = (): Record<string, string> => {
    const details: Record<string, string> = {};
    if (incidentDate) details.incident_datetime = incidentDate;
    // loss_type is what marine_physics_engine.py/git_rollover_engine.py
    // dispatch on (collision vs. grounding vs. not-applicable) -- omitting
    // it previously meant every claim filed through this form got no
    // physics reconstruction at all, independent of anything else entered.
    if (lossType) details.loss_type = lossType;

    if (claimType === "marine_hull") {
      if (vesselId) details.vessel_id = vesselId;
      if (navigationZone) details.navigation_zone = navigationZone;
      if (vesselSpeedKnots) details.vessel_speed_knots = vesselSpeedKnots;
      if (vesselHeading) details.vessel_heading = vesselHeading;
      if (seaState) details.sea_state = seaState;
      if (otherVesselInvolved) details.other_vessel_involved = otherVesselInvolved;
      if (otherVesselDetails) details.other_vessel_details = otherVesselDetails;
      if (otherVesselSpeedKnots) details.other_vessel_speed_knots = otherVesselSpeedKnots;
      if (otherVesselHeading) details.other_vessel_heading = otherVesselHeading;
      if (pointOfImpact) details.point_of_impact = pointOfImpact;
      if (waterDepthM) details.water_depth_m = waterDepthM;
      if (tideState) details.tide_state = tideState;
      if (damageLocation) details.damage_location = damageLocation;
    } else if (claimType === "marine_cargo") {
      if (shipmentId) details.shipment_id = shipmentId;
    } else if (claimType === "goods_in_transit") {
      if (vehicleReg) details.vehicle_reg = vehicleReg;
      if (driverName) details.driver_name = driverName;
      if (transporterName) details.transporter_name = transporterName;
      if (vehicleSpeedKmh) details.vehicle_speed_kmh = vehicleSpeedKmh;
      if (roadConditions) details.road_conditions = roadConditions;
      if (otherVehicleInvolvedGit) details.other_vehicle_involved = otherVehicleInvolvedGit;
      if (overturnCause) details.overturn_cause = overturnCause;
    }
    return details;
  };

  const handleSubmit = async () => {
    setSubmitError("");
    if (!selectedMember) {
      setSubmitError("Search for and select the matching member first.");
      return;
    }
    if (!selectedPolicyId) {
      setSubmitError("Select a policy for this member.");
      return;
    }
    if (!incidentDate) {
      setSubmitError("Incident date is required -- location, loss type, and narrative can all be left for the member to fill in from the email link if they're missing.");
      return;
    }

    setSubmitting(true);
    try {
      // Location/loss type/narrative are all allowed blank here -- whatever's
      // missing goes into the member notification below instead of blocking
      // claim creation on data only the member (who was actually there) may
      // be able to supply.
      const briefDescription = (lossType ? `${lossType}: ` : "") + (narrative.slice(0, 180) || "Details pending from member.");

      const coverage = await checkCoverage({
        member_id: selectedMember.member_id,
        claim_type: claimType,
        incident_date: incidentDate.slice(0, 10),
        incident_location: incidentLocation,
        brief_description: briefDescription,
      });
      if (coverage.detail && !coverage.success) {
        setSubmitError(`Coverage check failed: ${coverage.detail}`);
        return;
      }
      if (!coverage.success || coverage.coverage_decision !== "COVERED") {
        setSubmitError(coverage.message || (coverage.reasons?.join(" ")) || "This policy is not covered for this claim.");
        return;
      }

      const claimRes = await createClaim({
        coverage_check_id: coverage.check_id,
        member_id: selectedMember.member_id,
        policy_id: selectedPolicyId,
        incident_date: incidentDate.slice(0, 10),
        incident_location: incidentLocation,
        brief_description: briefDescription,
        claim_type: claimType,
        filed_by_analyst_id: analystId,
        filing_method: "form",
      });
      if (!claimRes.success && !claimRes.claim_id) {
        setSubmitError(claimRes.detail || "Couldn't create the claim.");
        return;
      }
      const claimId = claimRes.claim_id;

      const submitRes = await submitMemberClaim({
        claim_id: claimId,
        member_id: selectedMember.member_id,
        narrative: `${lossType}\n\n${narrative}`,
        estimated_cost: Number(estimatedValue) || 0,
        location: incidentLocation,
        incident_date: incidentDate.slice(0, 10),
        photos: [],
        structured_details: buildStructuredDetails(),
      });
      if (!submitRes.success) {
        setSubmitError(submitRes.detail || "Claim was created but details submission failed -- check the claim manually.");
        return;
      }

      // Upload each staged document -- best-effort per file, matching the
      // paper-form flow's convention (one failed attachment shouldn't
      // undo an already-created, already-submitted claim).
      for (const doc of stagedDocs) {
        try {
          await uploadDocument({
            claimId, party: "member", documentType: doc.documentType,
            uploaderId: selectedMember.member_id, file: doc.file,
          });
        } catch {
          // non-fatal, continue with the rest
        }
      }

      if (stagedTracking) {
        try {
          await uploadTrackingData({
            claimId, party: "member",
            dataType: claimType === "marine_hull" ? "ais_gps" : claimType === "goods_in_transit" ? "telematics" : "temperature_log",
            uploaderId: selectedMember.member_id, file: stagedTracking,
          });
        } catch {
          // non-fatal
        }
      }

      // Whatever the physics-relevant reconstruction fields are still
      // blank, the member (who actually has the vessel/vehicle in front of
      // them) is better placed to answer than the analyst guessing over
      // the phone -- and they can add documents/AIS-GPS-telematics data
      // themselves from the same link. Same discipline as Motor's wizard
      // notifying about blank fields, extended to marine's structured set.
      const blankFieldKeys = (
        [
          ["location", incidentLocation], ["loss_type", lossType], ["narrative", narrative],
          ["estimated_cost", estimatedValue],
          ...(claimType === "marine_hull"
            ? [
                ["vessel_speed_knots", vesselSpeedKnots], ["vessel_heading", vesselHeading], ["sea_state", seaState],
                ["point_of_impact", pointOfImpact], ["damage_location", damageLocation],
                ...(lossType === "Grounding or stranding" ? [["water_depth_m", waterDepthM], ["tide_state", tideState]] : []),
              ]
            : claimType === "goods_in_transit"
              ? [
                  ["vehicle_speed_kmh", vehicleSpeedKmh], ["road_conditions", roadConditions],
                  ...(lossType === "Collision or overturning" ? [["overturn_cause", overturnCause]] : []),
                ]
              : []),
        ] as [string, string][]
      )
        .filter(([, value]) => !value)
        .map(([key]) => key);

      try {
        const notifyRes = await notifyMemberToAddPhotos(claimId, analystId, blankFieldKeys);
        setNotifySent(notifyRes.success);
        setNotifyReason(notifyRes.success ? (notifyRes.sent_to || "") : (notifyRes.reason || ""));
      } catch {
        setNotifySent(false);
        setNotifyReason("Couldn't reach the notification service.");
      }

      setCreatedClaimId(claimId);
    } catch {
      setSubmitError("Something went wrong creating this claim -- please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const resetForm = () => {
    setSelectedMember(null);
    setPolicies([]);
    setSelectedPolicyId("");
    setMemberQuery("");
    setMemberResults([]);
    setHasSearchedMembers(false);
    setIncidentDate("");
    setIncidentLocation("");
    setLossType("");
    setNarrative("");
    setEstimatedValue("");
    setVesselId("");
    setNavigationZone("");
    setShipmentId("");
    setVehicleReg("");
    setDriverName("");
    setTransporterName("");
    setVesselSpeedKnots("");
    setVesselHeading("");
    setSeaState("");
    setOtherVesselInvolved("");
    setOtherVesselDetails("");
    setOtherVesselSpeedKnots("");
    setOtherVesselHeading("");
    setPointOfImpact("");
    setWaterDepthM("");
    setTideState("");
    setDamageLocation("");
    setVehicleSpeedKmh("");
    setRoadConditions("");
    setOtherVehicleInvolvedGit("");
    setOverturnCause("");
    setStagedDocs([]);
    setStagedTracking(null);
    setCreatedClaimId("");
    setNotifySent(false);
    setNotifyReason("");
    setSubmitError("");
    setOcrFiles([]);
    setExtracting(false);
    setOcrError("");
    setOcrExtracted(false);
    setOcrConfidence(0);
    setOcrQualityNotes("");
    setOcrAppearsGenuine(null);
  };

  if (createdClaimId) {
    return (
      <AnalystLayout>
        <div className="p-8 max-w-2xl mx-auto w-full">
          <div className="bg-card rounded-xl border border-border shadow-sm p-8 text-center space-y-4">
            <span className="material-symbols-outlined text-emerald-600 text-5xl">check_circle</span>
            <div>
              <h3 className="text-xl font-bold text-foreground">Claim Created</h3>
              <p className="text-sm text-muted-foreground mt-1">
                Claim <b className="text-foreground">{createdClaimId}</b> ({CLAIM_TYPE_META[claimType].label}) has been filed and is now processing.
              </p>
            </div>

            <div className={`text-left text-xs rounded-lg p-3.5 flex items-start gap-2.5 ${notifySent ? "bg-emerald-500/5 border border-emerald-500/20 text-emerald-700" : "bg-amber-500/5 border border-amber-500/20 text-amber-700"}`}>
              <span className="material-symbols-outlined text-[16px] mt-0.5">{notifySent ? "mark_email_read" : "warning"}</span>
              <p>
                {notifySent
                  ? `Emailed ${notifyReason || "the member"} a link to review this claim -- they can add supporting documents, ${claimType === "marine_hull" ? "an AIS/GPS track" : claimType === "goods_in_transit" ? "a telematics log" : "a temperature log"}, and fill in anything left blank.`
                  : `Couldn't email the member (${notifyReason || "unknown reason"}) -- follow up with them directly so evidence and any missing detail don't stall the claim.`}
              </p>
            </div>

            <div className="flex items-center justify-center gap-3">
              <Link to={`/analyst/claim/${createdClaimId}`} className="px-4 py-2.5 bg-primary text-primary-foreground rounded-lg text-sm font-bold hover:bg-primary/90 transition-colors">
                View Claim Report
              </Link>
              <button type="button" onClick={resetForm} className="px-4 py-2.5 border border-border rounded-lg text-sm font-bold hover:bg-muted transition-colors">
                File Another Claim
              </button>
            </div>
          </div>
        </div>
      </AnalystLayout>
    );
  }

  return (
    <AnalystLayout>
      <div className="p-8 max-w-4xl mx-auto w-full space-y-6">
        <div>
          <h2 className="text-3xl font-bold text-foreground flex items-center gap-2">
            <span className="material-symbols-outlined text-primary text-3xl">anchor</span>
            File a Marine Claim
          </h2>
          <p className="text-muted-foreground mt-1">Marine Hull, Marine Cargo, or Goods in Transit -- enter the loss details as reported.</p>
        </div>

        {/* Claim type */}
        <div className="bg-card rounded-xl border border-border shadow-sm p-5">
          <p className="text-xs font-black uppercase tracking-wider text-muted-foreground mb-3">Claim Type</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {(Object.keys(CLAIM_TYPE_META) as MarineClaimType[]).map((ct) => (
              <button
                key={ct}
                type="button"
                onClick={() => { setClaimType(ct); setLossType(""); setSelectedPolicyId(""); }}
                className={`flex items-center gap-2.5 px-4 py-3 rounded-lg border text-left transition-colors ${
                  claimType === ct ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"
                }`}
              >
                <span className={`material-symbols-outlined text-[22px] ${claimType === ct ? "text-primary" : "text-muted-foreground"}`}>{CLAIM_TYPE_META[ct].icon}</span>
                <span className={`text-sm font-bold ${claimType === ct ? "text-primary" : "text-foreground"}`}>{CLAIM_TYPE_META[ct].label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Upload & auto-extract the physical claim form -- optional */}
        <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden">
          <div className="px-5 py-3.5 border-b border-border">
            <p className="text-xs font-black uppercase tracking-wider text-muted-foreground">Upload Physical Claim Form (optional)</p>
          </div>
          <div className="p-5 space-y-3">
            <p className="text-xs text-muted-foreground">
              Photograph or scan the member's filled-in {CLAIM_TYPE_META[claimType].label} claim form -- the fields below get prefilled from it. Everything below stays editable either way.
            </p>
            <label className="block border-2 border-dashed border-border rounded-xl p-6 text-center cursor-pointer hover:border-primary/50 hover:bg-muted/30 transition-colors">
              <input
                type="file"
                accept="image/*,application/pdf"
                multiple
                className="hidden"
                onChange={(e) => setOcrFiles(Array.from(e.target.files || []))}
              />
              <span className="material-symbols-outlined text-3xl text-muted-foreground">document_scanner</span>
              <p className="text-sm font-bold text-foreground mt-1.5">Click to select page photos or a PDF</p>
              <p className="text-xs text-muted-foreground mt-0.5">One photo per page (up to 8), or a single multi-page PDF</p>
            </label>

            {ocrFiles.length > 0 && (
              <div className="flex gap-2 flex-wrap">
                {ocrFiles.map((f, i) => (
                  <div key={i} className="relative">
                    {f.type === "application/pdf" ? (
                      <div className="size-16 rounded-lg border border-border bg-muted/40 flex flex-col items-center justify-center gap-1 px-1">
                        <span className="material-symbols-outlined text-xl text-muted-foreground">picture_as_pdf</span>
                        <span className="text-[8px] text-muted-foreground text-center truncate w-full">{f.name}</span>
                      </div>
                    ) : (
                      <img src={URL.createObjectURL(f)} alt={f.name} className="size-16 object-cover rounded-lg border border-border" />
                    )}
                    <button
                      type="button"
                      onClick={() => setOcrFiles((prev) => prev.filter((_, fi) => fi !== i))}
                      className="absolute -top-1.5 -right-1.5 size-5 rounded-full bg-destructive text-white flex items-center justify-center text-[10px]"
                    >
                      <span className="material-symbols-outlined text-[12px]">close</span>
                    </button>
                  </div>
                ))}
              </div>
            )}

            {ocrError && <p className="text-sm text-destructive font-semibold">{ocrError}</p>}

            <button
              type="button"
              onClick={handleExtractForm}
              disabled={ocrFiles.length === 0 || extracting}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary text-primary-foreground rounded-lg text-sm font-bold hover:bg-primary/90 transition-colors disabled:opacity-50"
            >
              <span className="material-symbols-outlined text-[18px]">{extracting ? "hourglass_top" : "auto_awesome"}</span>
              {extracting ? "Reading the form..." : "Extract & Prefill Below"}
            </button>

            {ocrExtracted && (
              <div className={`rounded-xl border p-4 flex items-start gap-3 ${ocrConfidence >= 60 ? "bg-emerald-500/5 border-emerald-500/20" : "bg-amber-500/5 border-amber-500/20"}`}>
                <span className={`material-symbols-outlined ${ocrConfidence >= 60 ? "text-emerald-600" : "text-amber-600"}`}>{ocrConfidence >= 60 ? "check_circle" : "warning"}</span>
                <div>
                  <p className="text-sm font-bold text-foreground">Extraction confidence: {ocrConfidence}%{ocrAppearsGenuine === false && " -- document authenticity uncertain"}</p>
                  {ocrQualityNotes && <p className="text-xs text-muted-foreground mt-0.5">{ocrQualityNotes}</p>}
                  <p className="text-xs text-muted-foreground mt-1">Loss Details below were prefilled from the form -- check them against the physical document before submitting.</p>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Member matching */}
        <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden">
          <div className="px-5 py-3.5 border-b border-border">
            <p className="text-xs font-black uppercase tracking-wider text-muted-foreground">Policy Search</p>
          </div>
          <div className="p-5 space-y-4">
            <div className="flex items-center gap-2">
              <input
                value={memberQuery}
                onChange={(e) => setMemberQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && runMemberSearch(memberQuery)}
                placeholder="Search by company/policyholder name, phone, or member ID"
                className="flex-1 text-sm px-3 py-2.5 border border-border rounded-lg bg-background outline-none focus:ring-2 focus:ring-primary/40"
              />
              <button type="button" onClick={() => runMemberSearch(memberQuery)} disabled={searchingMembers} className="px-4 py-2.5 bg-muted rounded-lg text-sm font-bold hover:bg-muted/70 transition-colors">
                {searchingMembers ? "..." : "Search"}
              </button>
            </div>
            {hasSearchedMembers && !searchingMembers && memberResults.length === 0 && (
              <div className="text-xs text-amber-700 bg-amber-500/5 border border-amber-500/20 rounded-lg p-3">
                No matching member found for "{memberQuery}". A claim can only be filed for a member with an existing policy on file.
              </div>
            )}
            {memberResults.length > 0 && (
              <div className="space-y-1.5">
                {memberResults.map((m) => (
                  <button
                    type="button"
                    key={m.member_id}
                    onClick={() => selectMember(m)}
                    className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors ${selectedMember?.member_id === m.member_id ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"}`}
                  >
                    <p className="text-sm font-bold text-foreground">{m.name}</p>
                    <p className="text-xs text-muted-foreground">{m.member_id} · {m.phone} · {m.email}</p>
                  </button>
                ))}
              </div>
            )}
            {selectedMember && policies.length > 0 && (
              <div>
                <p className="text-[10px] font-bold uppercase text-muted-foreground mb-1.5">Policy</p>
                <select
                  value={selectedPolicyId}
                  onChange={(e) => setSelectedPolicyId(e.target.value)}
                  className="w-full text-sm px-3 py-2.5 border border-border rounded-lg bg-background outline-none focus:ring-2 focus:ring-primary/40"
                >
                  {policies.map((p: any) => (
                    <option key={p.policy_id} value={p.policy_id}>
                      {p.policy_number} · {p.cover_type}{p.policy_type && p.policy_type !== claimType ? ` (${p.policy_type} -- check this is the right policy)` : ""}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {selectedMember && policies.length === 0 && (
              <p className="text-xs text-amber-700">No policies on file for this member -- cannot proceed until one exists.</p>
            )}
          </div>
        </div>

        {/* Loss details */}
        <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden">
          <div className="px-5 py-3.5 border-b border-border">
            <p className="text-xs font-black uppercase tracking-wider text-muted-foreground">Loss Details</p>
          </div>
          <div className="p-5 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Incident Date/Time"><input type="datetime-local" value={incidentDate} onChange={(e) => setIncidentDate(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
              <Field label="Location"><input value={incidentLocation} onChange={(e) => setIncidentLocation(e.target.value)} placeholder="e.g. Mombasa port to Nairobi warehouse" className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
              <Field label="Loss Type">
                <select value={lossType} onChange={(e) => setLossType(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                  <option value="">Select...</option>
                  {CLAIM_TYPE_META[claimType].lossTypes.map((lt) => <option key={lt} value={lt}>{lt}</option>)}
                </select>
              </Field>
              <Field label="Estimated Value (KES)"><input type="number" value={estimatedValue} onChange={(e) => setEstimatedValue(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
            </div>

            {/* Type-specific fields */}
            {claimType === "marine_hull" && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <Field label="Vessel ID"><input value={vesselId} onChange={(e) => setVesselId(e.target.value)} placeholder="e.g. VES-M02" className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
                <Field label="Navigation Zone (as reported)"><input value={navigationZone} onChange={(e) => setNavigationZone(e.target.value)} placeholder="e.g. Kenyan coastal waters" className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
              </div>
            )}
            {claimType === "marine_cargo" && (
              <div className="grid grid-cols-1 gap-3 pt-1">
                <Field label="Shipment ID / Declaration Reference"><input value={shipmentId} onChange={(e) => setShipmentId(e.target.value)} placeholder="e.g. SHP-M01" className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
              </div>
            )}
            {claimType === "goods_in_transit" && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                <Field label="Vehicle Registration"><input value={vehicleReg} onChange={(e) => setVehicleReg(e.target.value)} placeholder="e.g. KDG 730T" className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
                <Field label="Driver"><input value={driverName} onChange={(e) => setDriverName(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
                <Field label="Transporter"><input value={transporterName} onChange={(e) => setTransporterName(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
              </div>
            )}

            <Field label="Narrative"><textarea value={narrative} onChange={(e) => setNarrative(e.target.value)} rows={5} placeholder="Describe what was reported -- who, what, when, how discovered." className="w-full text-sm px-3 py-2.5 border border-border rounded-lg bg-background outline-none resize-y" /></Field>

            {/* Physics-relevant detail, folded into the same card -- feeds
                marine_physics_engine.py / git_rollover_engine.py's actual
                reconstruction (same questions the member self-service
                chatbot asks directly). Cargo has no equivalent
                (temperature-excursion reconstruction only needs loss_type +
                the temperature log, both already above). */}
            {claimType === "marine_hull" && (
              <div className="space-y-4 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <Field label="Vessel Speed (knots)"><input type="number" value={vesselSpeedKnots} onChange={(e) => setVesselSpeedKnots(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
                  <Field label="Vessel Heading">
                    <select value={vesselHeading} onChange={(e) => setVesselHeading(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                      <option value="">Select...</option>
                      {HEADINGS.map((h) => <option key={h} value={h}>{h}</option>)}
                    </select>
                  </Field>
                  <Field label="Sea State">
                    <select value={seaState} onChange={(e) => setSeaState(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                      <option value="">Select...</option>
                      {SEA_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </Field>
                </div>

                <YesNoToggle label="Other vessel involved" value={otherVesselInvolved} onChange={setOtherVesselInvolved} />
                {otherVesselInvolved === "Yes" && (
                  <div className="space-y-3 pl-3 border-l-2 border-border">
                    <Field label="Other Vessel Details"><textarea value={otherVesselDetails} onChange={(e) => setOtherVesselDetails(e.target.value)} rows={2} placeholder="Name/type if known" className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none resize-y" /></Field>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <Field label="Other Vessel Speed (knots)"><input type="number" value={otherVesselSpeedKnots} onChange={(e) => setOtherVesselSpeedKnots(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
                      <Field label="Other Vessel Heading">
                        <select value={otherVesselHeading} onChange={(e) => setOtherVesselHeading(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                          <option value="">Select...</option>
                          {HEADINGS.map((h) => <option key={h} value={h}>{h}</option>)}
                        </select>
                      </Field>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <Field label="Point of Impact">
                    <select value={pointOfImpact} onChange={(e) => setPointOfImpact(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                      <option value="">Select...</option>
                      {IMPACT_POINTS.map((p) => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </Field>
                  <Field label="Damage Location">
                    <select value={damageLocation} onChange={(e) => setDamageLocation(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                      <option value="">Select...</option>
                      {DAMAGE_LOCATIONS.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                  </Field>
                  {lossType === "Grounding or stranding" && (
                    <Field label="Water Depth (m)"><input type="number" value={waterDepthM} onChange={(e) => setWaterDepthM(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
                  )}
                </div>
                {lossType === "Grounding or stranding" && (
                  <Field label="Tide State">
                    <select value={tideState} onChange={(e) => setTideState(e.target.value)} className="w-full sm:w-1/3 text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                      <option value="">Select...</option>
                      {TIDE_STATES.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </Field>
                )}
              </div>
            )}

            {claimType === "goods_in_transit" && (
              <div className="space-y-4 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Field label="Vehicle Speed (km/h)"><input value={vehicleSpeedKmh} onChange={(e) => setVehicleSpeedKmh(e.target.value)} placeholder="or N/A -- e.g. stationary/parked" className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none" /></Field>
                  <Field label="Road Conditions">
                    <select value={roadConditions} onChange={(e) => setRoadConditions(e.target.value)} className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                      <option value="">Select...</option>
                      {ROAD_CONDITIONS.map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </Field>
                </div>
                <YesNoToggle label="Other vehicle involved" value={otherVehicleInvolvedGit} onChange={setOtherVehicleInvolvedGit} />
                {lossType === "Collision or overturning" && (
                  <Field label="Cause of Overturning">
                    <select value={overturnCause} onChange={(e) => setOverturnCause(e.target.value)} className="w-full sm:w-1/2 text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none">
                      <option value="">Select...</option>
                      {OVERTURN_CAUSES.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </Field>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Evidence */}
        <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden">
          <div className="px-5 py-3.5 border-b border-border">
            <p className="text-xs font-black uppercase tracking-wider text-muted-foreground">Supporting Documents</p>
          </div>
          <div className="p-5 space-y-3">
            <div className="flex flex-wrap gap-2">
              {documentTypesFor(claimType).map((t) => (
                <button
                  key={t.value}
                  type="button"
                  onClick={() => setPendingDocType(t.value)}
                  className={`text-[10px] font-bold uppercase px-2.5 py-1.5 rounded-lg border transition-colors ${
                    pendingDocType === t.value ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:border-primary/40"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <input
              type="file"
              accept="image/*,application/pdf"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) addStagedDoc(f); e.target.value = ""; }}
              className="text-sm"
            />
            {stagedDocs.length > 0 && (
              <div className="space-y-1.5">
                {stagedDocs.map((d, i) => (
                  <div key={i} className="flex items-center justify-between text-xs bg-muted/30 rounded-lg px-3 py-2">
                    <span className="text-foreground font-medium">{d.file.name}</span>
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground uppercase text-[10px] font-bold">{ALL_DOCUMENT_TYPES.find((t) => t.value === d.documentType)?.label}</span>
                      <button type="button" onClick={() => setStagedDocs((prev) => prev.filter((_, pi) => pi !== i))} className="text-destructive">
                        <span className="material-symbols-outlined text-[16px]">close</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {(claimType === "marine_hull" || claimType === "goods_in_transit" || claimType === "marine_cargo") && (
          <div className="bg-card rounded-xl border border-border shadow-sm overflow-hidden">
            <div className="px-5 py-3.5 border-b border-border">
              <p className="text-xs font-black uppercase tracking-wider text-muted-foreground">
                {claimType === "marine_hull" ? "AIS / GPS Track" : claimType === "goods_in_transit" ? "Telematics Log" : "Temperature Log"}
              </p>
            </div>
            <div className="p-5 space-y-2">
              <p className="text-xs text-muted-foreground">
                {claimType === "marine_hull"
                  ? "CSV export of the vessel's AIS/GPS track around the incident time, if available."
                  : claimType === "goods_in_transit"
                    ? "CSV export of the vehicle's telematics (speed, position, lateral acceleration) around the incident time, if available."
                    : "CSV export of the reefer/temperature-logger readings for the transit, if available."}
              </p>
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => setStagedTracking(e.target.files?.[0] || null)}
                className="text-sm"
              />
              {stagedTracking && <p className="text-[11px] text-emerald-600">{stagedTracking.name} selected</p>}
            </div>
          </div>
        )}

        {!selectedMember && (
          <p className="text-xs text-amber-700 px-1 flex items-center gap-1.5"><span className="material-symbols-outlined text-[14px]">info</span>Search for and select the matching member above to enable claim creation.</p>
        )}
        {selectedMember && !selectedPolicyId && (
          <p className="text-xs text-amber-700 px-1 flex items-center gap-1.5"><span className="material-symbols-outlined text-[14px]">info</span>Select a policy for {selectedMember.name} above to enable claim creation.</p>
        )}
        {submitError && <p className="text-sm text-destructive font-semibold px-1">{submitError}</p>}

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting}
            className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-primary text-primary-foreground rounded-lg text-sm font-bold hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-[18px]">{submitting ? "hourglass_top" : "check_circle"}</span>
            {submitting ? "Creating claim..." : "Validate & Create Claim"}
          </button>
        </div>
      </div>
    </AnalystLayout>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="text-[10px] font-bold uppercase text-muted-foreground mb-1">{label}</p>
      {children}
    </div>
  );
}

function YesNoToggle({
  label, value, onChange,
}: {
  label: string; value: "Yes" | "No" | ""; onChange: (v: "Yes" | "No") => void;
}) {
  return (
    <div className="flex items-center justify-between">
      <p className="text-sm font-semibold text-foreground">{label}</p>
      <div className="flex gap-1.5">
        {(["Yes", "No"] as const).map((opt) => (
          <button
            type="button"
            key={opt}
            onClick={() => onChange(opt)}
            className={`px-3 py-1 rounded-lg text-xs font-bold transition-colors ${value === opt ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:bg-muted/70"}`}
          >
            {opt}
          </button>
        ))}
      </div>
    </div>
  );
}
