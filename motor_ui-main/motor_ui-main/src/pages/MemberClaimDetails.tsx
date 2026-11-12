import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams, Link } from "react-router-dom";
import MemberLayout from "@/layouts/MemberLayout";
import {
  getMemberClaimDetails, submitMemberFieldAnswers, MEMBER_FIELD_LABELS,
  uploadDocument, uploadTrackingData,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import DocumentsPanel from "@/components/DocumentsPanel";
import PhotosPanel from "@/components/PhotosPanel";

// Same option vocabularies as AnalystMarineClaimForm.tsx / MarineClaimChatbot.tsx
// -- marine_physics_engine.py / git_rollover_engine.py match against these
// exact strings, so the member has to speak the same vocabulary the
// analyst/chatbot intake already does.
const HEADINGS = ["North", "North-East", "East", "South-East", "South", "South-West", "West", "North-West"];
const SEA_STATES = ["Calm", "Slight", "Moderate", "Rough", "Very rough / storm"];
const TIDE_STATES = ["Rising", "Falling", "High", "Low", "Unknown"];
const IMPACT_POINTS = ["Bow", "Stern", "Port side", "Starboard side", "Amidships", "Unknown"];
const DAMAGE_LOCATIONS = ["Above waterline", "Below waterline", "Both", "Unknown"];
const ROAD_CONDITIONS = ["N/A", "Dry", "Wet", "Poor / potholed", "Under construction"];
const OVERTURN_CAUSES = ["N/A", "Swerved to avoid something", "Brake failure", "Tyre burst", "Overtaking", "Lost control on a bend", "Other"];

type IncidentFieldSpec = { key: string; label: string; type: "text" | "number" | "select"; options?: string[] };

const INCIDENT_FIELDS_BY_CATEGORY: Record<string, IncidentFieldSpec[]> = {
  marine_hull: [
    { key: "loss_type", label: "Loss Type", type: "select", options: ["Collision", "Contact with fixed object (quay, jetty, pier)", "Grounding or stranding", "Machinery damage", "Fire", "Storm damage", "Heavy weather and contact damage"] },
    { key: "vessel_speed_knots", label: "Vessel Speed (knots)", type: "number" },
    { key: "vessel_heading", label: "Vessel Heading", type: "select", options: HEADINGS },
    { key: "sea_state", label: "Sea State", type: "select", options: SEA_STATES },
    { key: "other_vessel_involved", label: "Other Vessel Involved", type: "select", options: ["Yes", "No"] },
    { key: "other_vessel_details", label: "Other Vessel Details", type: "text" },
    { key: "other_vessel_speed_knots", label: "Other Vessel Speed (knots)", type: "number" },
    { key: "other_vessel_heading", label: "Other Vessel Heading", type: "select", options: HEADINGS },
    { key: "point_of_impact", label: "Point of Impact", type: "select", options: IMPACT_POINTS },
    { key: "water_depth_m", label: "Water Depth (m)", type: "number" },
    { key: "tide_state", label: "Tide State", type: "select", options: TIDE_STATES },
    { key: "damage_location", label: "Damage Location", type: "select", options: DAMAGE_LOCATIONS },
  ],
  marine_cargo: [
    { key: "loss_type", label: "Loss Type", type: "select", options: ["Water damage", "Shortage or non-delivery", "Breakage", "Temperature damage", "Theft", "General average"] },
  ],
  goods_in_transit: [
    { key: "loss_type", label: "Loss Type", type: "select", options: ["Collision or overturning", "Theft or hijacking", "Shortage", "Wet damage", "Loading or unloading damage", "Temperature damage"] },
    { key: "vehicle_speed_kmh", label: "Vehicle Speed (km/h)", type: "text" },
    { key: "road_conditions", label: "Road Conditions", type: "select", options: ROAD_CONDITIONS },
    { key: "other_vehicle_involved", label: "Other Vehicle Involved", type: "select", options: ["Yes", "No"] },
    { key: "overturn_cause", label: "Cause of Overturning", type: "select", options: OVERTURN_CAUSES },
  ],
};

// No "Claim Form" option here -- the analyst already uploaded the original
// paper form at intake, so this is only for evidence that shows up later.
const MARINE_DOC_TYPES: Record<string, { value: string; label: string }[]> = {
  marine_hull: [
    { value: "survey_report", label: "Survey Report" },
    { value: "master_statement", label: "Master's Statement" },
    { value: "other", label: "Other" },
  ],
  marine_cargo: [
    { value: "invoice", label: "Invoice" },
    { value: "packing_list", label: "Packing List" },
    { value: "bill_of_lading", label: "Bill of Lading" },
    { value: "delivery_note", label: "Delivery Note" },
    { value: "survey_report", label: "Survey Report" },
    { value: "other", label: "Other" },
  ],
  goods_in_transit: [
    { value: "invoice", label: "Invoice" },
    { value: "packing_list", label: "Packing List" },
    { value: "bill_of_lading", label: "Bill of Lading" },
    { value: "delivery_note", label: "Delivery Note" },
    { value: "other", label: "Other" },
  ],
};

const TRACKING_TYPE_BY_CATEGORY: Record<string, "ais_gps" | "telematics" | "temperature_log"> = {
  marine_hull: "ais_gps",
  goods_in_transit: "telematics",
  marine_cargo: "temperature_log",
};

const TRACKING_LABEL: Record<string, string> = {
  marine_hull: "AIS / GPS Track",
  goods_in_transit: "Telematics Log",
  marine_cargo: "Temperature Log",
};

export default function MemberClaimDetails() {
  const { claimId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [pendingAnswers, setPendingAnswers] = useState<Record<string, string>>({});
  const [savingAnswers, setSavingAnswers] = useState(false);
  const [answersError, setAnswersError] = useState("");

  // Marine/GIT incident-detail edit buffer -- reset to whatever the server
  // last returned every time data reloads (initial load, and after a save),
  // so this never drifts out of sync with what's actually stored.
  const [incidentValues, setIncidentValues] = useState<Record<string, string>>({});
  const [savingIncident, setSavingIncident] = useState(false);
  const [incidentError, setIncidentError] = useState("");
  const [incidentSaved, setIncidentSaved] = useState(false);

  const [pendingDocType, setPendingDocType] = useState("");
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [docUploadMsg, setDocUploadMsg] = useState("");

  const [trackingFile, setTrackingFile] = useState<File | null>(null);
  const [uploadingTracking, setUploadingTracking] = useState(false);
  const [trackingMsg, setTrackingMsg] = useState("");

  const refetch = () => {
    const memberId = localStorage.getItem("memberId");
    if (!memberId || !claimId) return;
    getMemberClaimDetails(claimId, memberId)
      .then((d) => {
        if (d?.member_info?.name) localStorage.setItem("memberName", d.member_info.name);
        setData(d);
        setIncidentValues(d?.incident_details || {});
        setLoading(false);
      })
      .catch(() => setLoading(false));
  };

  useEffect(() => {
    // A notification email links here with ?member_id=... so the member
    // doesn't need to already be logged in on this device -- same trust
    // level as the login screen itself (member-ID lookup, no password),
    // not a downgrade from it.
    // The link is addressed to a specific member, so it wins over whoever
    // else is signed in on this browser -- otherwise the claim is requested
    // as the wrong member and refused, which read as a generic failure.
    const linkedMemberId = searchParams.get("member_id");
    if (linkedMemberId && linkedMemberId !== localStorage.getItem("memberId")) {
      localStorage.setItem("memberId", linkedMemberId);
      localStorage.removeItem("memberName");
      localStorage.removeItem("memberData");
    }

    const memberId = localStorage.getItem("memberId");
    if (!memberId || !claimId) {
      navigate("/member/login");
      return;
    }
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claimId, navigate]);

  if (loading) {
    return (
      <MemberLayout>
        <div className="flex items-center justify-center h-full min-h-[400px]">
          <div className="flex flex-col items-center gap-2">
            <div className="size-8 border-4 border-primary border-t-transparent rounded-full animate-spin"></div>
            <p className="text-muted-foreground font-medium">Loading your claim...</p>
          </div>
        </div>
      </MemberLayout>
    );
  }

  if (!data?.success) {
    return (
      <MemberLayout>
        <div className="flex items-center justify-center h-full p-8 text-center">
          <div className="max-w-md space-y-4">
            <span className="material-symbols-outlined text-destructive text-6xl">error</span>
            <h2 className="text-2xl font-bold">Couldn't load this claim</h2>
            {data?.detail && <p className="text-sm text-muted-foreground">{String(data.detail)}</p>}
            <Link to="/member/dashboard" className="inline-block px-6 py-2 bg-primary text-primary-foreground rounded-lg font-bold">Return to Dashboard</Link>
          </div>
        </div>
      </MemberLayout>
    );
  }

  const claim = data.claim_details || {};

  const claimCategory: string = data.claim_category || "";
  const incidentOriginal: Record<string, string> = data.incident_details_original || {};
  const incidentFieldSpecs = INCIDENT_FIELDS_BY_CATEGORY[claimCategory] || [];
  const isMarineClaim = incidentFieldSpecs.length > 0;

  // pending_member_fields can carry both flat-column keys (estimated_cost/
  // location/narrative) and marine incident_details keys (loss_type, etc.)
  // -- the flat ones render below as plain text inputs, but the marine ones
  // already get a proper labeled dropdown in the Incident Detail card above,
  // so they're excluded here rather than showing twice in two different
  // input styles.
  const FLAT_PENDING_FIELDS = new Set(["estimated_cost", "location", "narrative"]);
  let pendingFields: string[] = [];
  try {
    const allPending: string[] = claim.pending_member_fields ? JSON.parse(claim.pending_member_fields) : [];
    pendingFields = allPending.filter((k) => FLAT_PENDING_FIELDS.has(k));
  } catch {
    pendingFields = [];
  }

  const saveIncidentDetails = async () => {
    const memberId = localStorage.getItem("memberId") || "";
    const toSend: Record<string, string> = {};
    for (const spec of incidentFieldSpecs) {
      const v = incidentValues[spec.key];
      if (v && v !== (data.incident_details || {})[spec.key]) toSend[spec.key] = v;
    }
    if (Object.keys(toSend).length === 0) {
      setIncidentError("Change at least one field before saving.");
      return;
    }
    setSavingIncident(true);
    setIncidentError("");
    setIncidentSaved(false);
    try {
      const res = await submitMemberFieldAnswers(claimId || "", memberId, toSend);
      if (!res.success) {
        setIncidentError(res.detail || "Couldn't save -- please try again.");
        return;
      }
      setIncidentSaved(true);
      refetch();
    } catch {
      setIncidentError("Couldn't save -- please try again.");
    } finally {
      setSavingIncident(false);
    }
  };

  const handleUploadDoc = async (file: File) => {
    if (!pendingDocType) {
      setDocUploadMsg("Choose a document type first.");
      return;
    }
    const memberId = localStorage.getItem("memberId") || "";
    setUploadingDoc(true);
    setDocUploadMsg("");
    try {
      const res = await uploadDocument({
        claimId: claimId || "", party: "member", documentType: pendingDocType as any,
        uploaderId: memberId, file,
      });
      setDocUploadMsg(res.success ? "Uploaded." : (res.detail || "Upload failed -- please try again."));
      if (res.success) refetch();
    } catch {
      setDocUploadMsg("Upload failed -- please try again.");
    } finally {
      setUploadingDoc(false);
    }
  };

  const handleUploadTracking = async () => {
    const dataType = TRACKING_TYPE_BY_CATEGORY[claimCategory];
    if (!trackingFile || !dataType) return;
    const memberId = localStorage.getItem("memberId") || "";
    setUploadingTracking(true);
    setTrackingMsg("");
    try {
      const res = await uploadTrackingData({
        claimId: claimId || "", party: "member", dataType, uploaderId: memberId, file: trackingFile,
      });
      setTrackingMsg(res.success ? "Uploaded." : (res.detail || "Upload failed -- please try again."));
      if (res.success) { setTrackingFile(null); refetch(); }
    } catch {
      setTrackingMsg("Upload failed -- please try again.");
    } finally {
      setUploadingTracking(false);
    }
  };

  const submitPendingAnswers = async () => {
    const memberId = localStorage.getItem("memberId") || "";
    const toSend: Record<string, string> = {};
    for (const key of pendingFields) {
      if (pendingAnswers[key]?.trim()) toSend[key] = pendingAnswers[key].trim();
    }
    if (Object.keys(toSend).length === 0) {
      setAnswersError("Fill in at least one field before submitting.");
      return;
    }
    setSavingAnswers(true);
    setAnswersError("");
    try {
      const res = await submitMemberFieldAnswers(claimId || "", memberId, toSend);
      if (!res.success) {
        setAnswersError(res.detail || "Couldn't save your answers -- please try again.");
        return;
      }
      setPendingAnswers({});
      refetch();
    } catch {
      setAnswersError("Couldn't save your answers -- please try again.");
    } finally {
      setSavingAnswers(false);
    }
  };

  return (
    <MemberLayout>
      <div className="p-6 md:p-10 space-y-8 max-w-4xl mx-auto">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Claim</p>
            <h1 className="text-2xl font-black text-foreground">{claimId}</h1>
          </div>
          <Badge variant="outline" className="capitalize font-bold">{claim.risk_level ? `${claim.risk_level} priority` : "Under review"}</Badge>
        </div>

        {pendingFields.length > 0 && (
          <Card className="overflow-hidden border-none shadow-sm border border-amber-500/30">
            <CardHeader className="bg-amber-500/10 border-b border-amber-500/20">
              <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2 text-amber-700">
                <span className="material-symbols-outlined">edit_note</span>
                A Few Things Were Left Blank on Your Form
              </CardTitle>
            </CardHeader>
            <CardContent className="pt-6 space-y-3">
              <p className="text-xs text-muted-foreground">Please fill in what you can below.</p>
              {pendingFields.map((key) => (
                <div key={key}>
                  <p className="text-[10px] font-black uppercase text-muted-foreground mb-1">{MEMBER_FIELD_LABELS[key] || key}</p>
                  {key === "narrative" ? (
                    <textarea
                      value={pendingAnswers[key] || ""}
                      onChange={(e) => setPendingAnswers({ ...pendingAnswers, [key]: e.target.value })}
                      rows={3}
                      className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none resize-y"
                    />
                  ) : (
                    <input
                      type={key === "estimated_cost" ? "number" : "text"}
                      value={pendingAnswers[key] || ""}
                      onChange={(e) => setPendingAnswers({ ...pendingAnswers, [key]: e.target.value })}
                      className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none"
                    />
                  )}
                </div>
              ))}
              {answersError && <p className="text-sm text-destructive font-semibold">{answersError}</p>}
              <button
                type="button"
                onClick={submitPendingAnswers}
                disabled={savingAnswers}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary text-primary-foreground rounded-lg text-sm font-bold hover:bg-primary/90 transition-colors disabled:opacity-50"
              >
                {savingAnswers ? "Saving..." : "Save Answers"}
              </button>
            </CardContent>
          </Card>
        )}

        <Card className="overflow-hidden border-none shadow-sm">
          <CardHeader className="bg-primary/5 border-b border-primary/10">
            <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2 text-primary">
              <span className="material-symbols-outlined">summarize</span>
              Claim Summary
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-6 grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-[10px] font-black uppercase text-muted-foreground">Location</p>
              <p className="font-semibold">{claim.location || "—"}</p>
            </div>
            <div>
              <p className="text-[10px] font-black uppercase text-muted-foreground">Estimated Cost</p>
              <p className="font-semibold">{claim.estimated_cost ? `KES ${Number(claim.estimated_cost).toLocaleString()}` : "—"}</p>
            </div>
            <div className="col-span-2">
              <p className="text-[10px] font-black uppercase text-muted-foreground">Narrative</p>
              <p className="font-medium text-foreground/90 leading-relaxed">{claim.narrative || "—"}</p>
            </div>
          </CardContent>
        </Card>

        {isMarineClaim && (
          <Card className="overflow-hidden border-none shadow-sm">
            <CardHeader className="bg-primary/5 border-b border-primary/10">
              <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2 text-primary">
                <span className="material-symbols-outlined">edit_document</span>
                Incident Detail
              </CardTitle>
            </CardHeader>
            <CardContent className="pt-6 space-y-4">
              <p className="text-xs text-muted-foreground">
                These help us reconstruct what happened. Review and correct anything that isn't right --
                where a field shows what was originally recorded, that stays visible even after you change it.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {incidentFieldSpecs.map((spec) => {
                  const original = incidentOriginal[spec.key];
                  const current = incidentValues[spec.key] ?? "";
                  return (
                    <div key={spec.key}>
                      <p className="text-[10px] font-black uppercase text-muted-foreground mb-1">{spec.label}</p>
                      {spec.type === "select" ? (
                        <select
                          value={current}
                          onChange={(e) => setIncidentValues({ ...incidentValues, [spec.key]: e.target.value })}
                          className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none"
                        >
                          <option value="">Select...</option>
                          {(spec.options || []).map((o) => <option key={o} value={o}>{o}</option>)}
                        </select>
                      ) : (
                        <input
                          type={spec.type}
                          value={current}
                          onChange={(e) => setIncidentValues({ ...incidentValues, [spec.key]: e.target.value })}
                          className="w-full text-sm px-3 py-2 border border-border rounded-lg bg-background outline-none"
                        />
                      )}
                      {original && original !== current && (
                        <p className="text-[10px] text-muted-foreground mt-1">Originally recorded: {original}</p>
                      )}
                    </div>
                  );
                })}
              </div>
              {incidentError && <p className="text-sm text-destructive font-semibold">{incidentError}</p>}
              {incidentSaved && !incidentError && <p className="text-sm text-emerald-600 font-semibold">Saved.</p>}
              <button
                type="button"
                onClick={saveIncidentDetails}
                disabled={savingIncident}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-primary text-primary-foreground rounded-lg text-sm font-bold hover:bg-primary/90 transition-colors disabled:opacity-50"
              >
                {savingIncident ? "Saving..." : "Save Changes"}
              </button>
            </CardContent>
          </Card>
        )}

        <Card className="overflow-hidden border-none shadow-sm">
          <CardHeader className="bg-primary/5 border-b border-primary/10">
            <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2 text-primary">
              <span className="material-symbols-outlined">photo_library</span>
              Damage Photos
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-6">
            <p className="text-xs text-muted-foreground mb-4">
              Didn't have photos ready when you filed, or want to add more? Upload them here.
            </p>
            <PhotosPanel
              claimId={claimId || ""}
              uploaderType="member"
              uploaderId={localStorage.getItem("memberId") || ""}
              initialPhotos={data.photos || []}
              partyFilter="member"
            />
          </CardContent>
        </Card>

        <Card className="overflow-hidden border-none shadow-sm">
          <CardHeader className="bg-primary/5 border-b border-primary/10">
            <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2 text-primary">
              <span className="material-symbols-outlined">document_scanner</span>
              Your Supporting Documents
            </CardTitle>
          </CardHeader>
          <CardContent className="pt-6">
            <p className="text-xs text-muted-foreground mb-4">
              Here's what we read from any police abstract, ID, or other documents uploaded for this claim.
              If something looks wrong, correct it below.
            </p>
            <DocumentsPanel
              documents={data.documents || []}
              viewerParty="member"
              correctorId={localStorage.getItem("memberId") || ""}
              onCorrected={refetch}
              // Suppressed for marine claims -- its built-in uploader only
              // offers Motor's document types (Police Abstract/ID/Garage
              // Quote), none of which apply here. The marine-specific
              // uploader below covers this instead.
              claimId={isMarineClaim ? undefined : claimId}
            />

            {isMarineClaim && (
              <div className="mt-6 pt-6 border-t border-border space-y-3">
                <p className="text-[10px] font-black uppercase text-muted-foreground">Add a New Document</p>
                <div className="flex flex-wrap gap-2">
                  {(MARINE_DOC_TYPES[claimCategory] || []).map((t) => (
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
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) handleUploadDoc(f); e.target.value = ""; }}
                  disabled={uploadingDoc}
                  className="text-sm"
                />
                {docUploadMsg && <p className="text-xs text-muted-foreground">{docUploadMsg}</p>}
              </div>
            )}
          </CardContent>
        </Card>

        {isMarineClaim && TRACKING_TYPE_BY_CATEGORY[claimCategory] && (
          <Card className="overflow-hidden border-none shadow-sm">
            <CardHeader className="bg-primary/5 border-b border-primary/10">
              <CardTitle className="text-sm font-black uppercase tracking-widest flex items-center gap-2 text-primary">
                <span className="material-symbols-outlined">satellite_alt</span>
                {TRACKING_LABEL[claimCategory]}
              </CardTitle>
            </CardHeader>
            <CardContent className="pt-6 space-y-3">
              <p className="text-xs text-muted-foreground">
                {claimCategory === "marine_hull"
                  ? "CSV export of the vessel's AIS/GPS track around the incident time, if available."
                  : claimCategory === "goods_in_transit"
                    ? "CSV export of the vehicle's telematics (speed, position, lateral acceleration) around the incident time, if available."
                    : "CSV export of the reefer/temperature-logger readings for the transit, if available."}
              </p>
              <div className="flex items-center gap-3">
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(e) => setTrackingFile(e.target.files?.[0] || null)}
                  className="text-sm"
                />
                <button
                  type="button"
                  onClick={handleUploadTracking}
                  disabled={!trackingFile || uploadingTracking}
                  className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-xs font-bold hover:bg-primary/90 transition-colors disabled:opacity-50"
                >
                  {uploadingTracking ? "Uploading..." : "Upload"}
                </button>
              </div>
              {trackingMsg && <p className="text-xs text-muted-foreground">{trackingMsg}</p>}
            </CardContent>
          </Card>
        )}
      </div>
    </MemberLayout>
  );
}
