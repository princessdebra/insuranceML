import { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import MemberLayout from "@/layouts/MemberLayout";
import {
  checkCoverage, getMemberPolicies, createClaim, submitMemberClaim, assessNarrative,
  ensureOllamaReady, uploadDocument, uploadTrackingData, ExtractedIntakeFacts,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { format } from "date-fns";
import { useSpeechToText } from "@/hooks/useSpeechToText";
import { getSessionId, getSessionName } from "@/lib/session";

// Marine claimant intake -- member self-service equivalent of
// AnalystMarineClaimForm.tsx (which stays as the phone/email-intake channel
// for an analyst), same conversational shape as ClaimChatbot.tsx /
// DomesticClaimChatbot.tsx. Asks materially more detail than the analyst
// form's flat fields -- speed, heading, point of impact, other-party
// involvement, sea/road conditions -- so that a future physics-reconstruction
// pass (not built yet; physics_engine.py is Motor-specific today) has real
// claimant-confirmed inputs to work from instead of having to guess from
// narrative prose, the same reasoning ClaimChatbot.tsx already applies to
// other_vehicle_position for Motor collisions.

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

const DOCUMENT_TYPES: { value: "invoice" | "packing_list" | "bill_of_lading" | "delivery_note" | "survey_report" | "master_statement" | "police_abstract" | "other"; label: string }[] = [
  { value: "invoice", label: "Invoice" },
  { value: "packing_list", label: "Packing List" },
  { value: "bill_of_lading", label: "Bill of Lading" },
  { value: "delivery_note", label: "Delivery / Gate / Weighbridge Record" },
  { value: "survey_report", label: "Survey Report" },
  { value: "master_statement", label: "Master's Statement" },
  { value: "police_abstract", label: "Police Abstract" },
  { value: "other", label: "Other" },
];

const RESPONSES = {
  GREETING: (name: string) => [
    `Hello ${name}! I'm your AI Claims Assistant for Marine claims. Which kind of loss is this?`,
    `Hi ${name}! Let's get your marine claim started. What type of loss are you reporting?`,
  ],
  ASK_LOSS_TYPE: ["What best describes what happened?"],
  ANALYZING_COVERAGE: ["Checking your policy and coverage eligibility..."],
  FETCHING_POLICY: ["Retrieving your policy details from the secure vault..."],
  CREATING_CLAIM: ["Registering your claim and notifying our assessment team..."],
  ANALYZING_NARRATIVE: ["One moment, checking if I have enough detail for the assessor..."],
  ASK_NARRATIVE_FOLLOWUP_INTRO: [
    "Thanks — just a couple of things I need before I can check your coverage: ",
    "Almost there, I just need a bit more detail: ",
  ],
  // Combined final step: estimated cost + photos/documents/tracking data
  // together, instead of separate questions.
  ASK_FINAL_STEP: [
    "Last step — what's your estimated claim value in KES, and please attach any photos or supporting documents.",
    "Almost done: give me a rough claim value in KES and upload any photos/documents you have, then submit.",
  ],
  SUBMITTING: ["Uploading evidence and finalizing your submission..."],
};

// Bracketed hints for the one combined "describe what happened" question --
// list everything the old per-field chain used to ask separately, so a
// single detailed answer can cover it all. Whatever this doesn't clearly
// state gets asked as a single live follow-up instead of a fixed sequence.
const NARRATIVE_HINTS: Record<MarineClaimType, string> = {
  marine_hull:
    "mention the date and where it happened, the vessel's ID, what waters it was operating in, its " +
    "speed and heading, the sea conditions, whether another vessel was involved (and if so, where " +
    "the impact was), the water depth and tide state if it was a grounding, and where the damage is " +
    "on the vessel",
  marine_cargo:
    "mention the date and where it happened, the shipment ID, how many units/cartons/pallets were " +
    "documented as shipped versus what was actually received, and whether the container/consignment " +
    "seal was intact on arrival",
  goods_in_transit:
    "mention the date and where it happened, the carrying vehicle's registration number, the driver's " +
    "name, the transport company, the vehicle's speed and the road conditions, whether another " +
    "vehicle was involved, and what caused the incident",
};

// Passed to assessNarrative()'s extra_fields so the same backend endpoint
// can extract each domain's own structured fields, without a hardcoded
// per-domain schema on the backend.
const EXTRA_FIELDS: Record<MarineClaimType, Record<string, string>> = {
  marine_hull: {
    vessel_id: "the vessel's ID/registration number",
    navigation_zone: "the waters it was operating in, e.g. 'Kenyan coastal waters'",
    vessel_speed_knots: "the vessel's speed in knots at the time, numeric only",
    vessel_heading: "the vessel's heading/direction, one of North/North-East/East/South-East/South/South-West/West/North-West",
    sea_state: "sea conditions, one of Calm/Slight/Moderate/Rough/Very rough or storm",
    other_vessel_involved: "'Yes' or 'No' -- was another vessel involved (only relevant for a collision)",
    other_vessel_details: "a short description of the other vessel, if involved",
    point_of_impact: "where on the vessel the impact was, one of Bow/Stern/Port side/Starboard side/Amidships",
    water_depth_m: "approximate water depth in metres where a grounding occurred, numeric only",
    tide_state: "tide state at the time, one of Rising/Falling/High/Low",
    damage_location: "where the damage is, one of Above waterline/Below waterline/Both",
  },
  marine_cargo: {
    shipment_id: "the shipment ID or declaration reference",
    quantity_documented: "units/cartons/pallets documented as shipped, numeric only",
    quantity_received: "units/cartons/pallets actually received, numeric only",
    seal_intact: "'Yes' or 'No' -- was the container/consignment seal intact on arrival",
  },
  goods_in_transit: {
    vehicle_reg: "registration number of the vehicle carrying the consignment",
    transporter_name: "the transport company handling the consignment",
    vehicle_speed_kmh: "the vehicle's speed in km/h at the time, numeric only",
    road_conditions: "road conditions, one of Dry/Wet/Poor or potholed/Under construction",
    other_vehicle_involved: "'Yes' or 'No' -- was another vehicle involved",
    other_vehicle_position: "where the other vehicle was relative to the claimant's, if involved",
    overturn_cause: "what caused the incident, e.g. swerved to avoid something/brake failure/tyre burst/overtaking/lost control on a bend",
  },
};

type Message = { sender: "bot" | "user"; text?: string; component?: React.ReactNode };

const HEADINGS = ["North", "North-East", "East", "South-East", "South", "South-West", "West", "North-West"];
const SEA_STATES = ["Calm", "Slight", "Moderate", "Rough", "Very rough / storm"];
const TIDE_STATES = ["Rising", "Falling", "High", "Low", "Unknown"];
const IMPACT_POINTS = ["Bow", "Stern", "Port side", "Starboard side", "Amidships", "Unknown"];
const DAMAGE_LOCATIONS = ["Above waterline", "Below waterline", "Both", "Unknown"];
const ROAD_CONDITIONS = ["Dry", "Wet", "Poor / potholed", "Under construction"];
const OVERTURN_CAUSES = ["Swerved to avoid something", "Brake failure", "Tyre burst", "Overtaking", "Lost control on a bend", "Other"];

export default function MarineClaimChatbot() {
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement>(null);

  const memberId = getSessionId("member") || "";
  const memberName = getSessionName("member") || "Member";

  const [messages, setMessages] = useState<Message[]>([]);
  const [step, setStep] = useState("START");
  const [inputValue, setInputValue] = useState("");
  const [isTyping, setIsTyping] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [inputValue]);

  const speech = useSpeechToText({
    onTranscript: (finalText) => {
      setInputValue((prev) => (prev.trim() ? `${prev.trim()} ${finalText}` : finalText));
    },
  });

  const formDataRef = useRef({
    member_id: memberId,
    claim_type: "marine_cargo" as MarineClaimType,
    loss_type: "",
    incident_date: "",
    incident_location: "",
    brief_description: "",
    coverage_check_id: "",
    policy_id: "",
    claim_id: "",
    narrative: "",
    estimated_cost: "",
    // Hull
    vessel_id: "",
    navigation_zone: "",
    incident_lat: "",
    incident_lon: "",
    vessel_speed_knots: "",
    vessel_heading: "",
    sea_state: "",
    other_vessel_involved: "",
    other_vessel_details: "",
    other_vessel_speed_knots: "",
    other_vessel_heading: "",
    point_of_impact: "",
    water_depth_m: "",
    tide_state: "",
    damage_location: "",
    // Cargo
    shipment_id: "",
    quantity_documented: "",
    quantity_received: "",
    seal_intact: "",
    // Goods in Transit
    vehicle_reg: "",
    driver_name: "",
    transporter_name: "",
    vehicle_speed_kmh: "",
    road_conditions: "",
    other_vehicle_involved: "",
    other_vehicle_position: "",
    overturn_cause: "",
  });

  const [formData, setFormData] = useState(formDataRef.current);
  const [photos, setPhotos] = useState<File[]>([]);
  const [stagedDocs, setStagedDocs] = useState<{ file: File; documentType: typeof DOCUMENT_TYPES[number]["value"] }[]>([]);
  const [pendingDocType, setPendingDocType] = useState<typeof DOCUMENT_TYPES[number]["value"]>("invoice");
  const [stagedTracking, setStagedTracking] = useState<File | null>(null);
  const [finalCostInput, setFinalCostInput] = useState("");

  const narrativeClarifyRoundRef = useRef(0);
  const narrativeGuessesRef = useRef<ExtractedIntakeFacts>({});

  const updateForm = (updates: Partial<typeof formDataRef.current>) => {
    const newData = { ...formDataRef.current, ...updates };
    formDataRef.current = newData;
    setFormData(newData);
  };

  const getRand = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];

  const addBotMessage = async (text?: string, component?: React.ReactNode) => {
    setIsTyping(true);
    await new Promise((resolve) => setTimeout(resolve, 1000 + Math.random() * 1000));
    setIsTyping(false);
    if (!text) {
      setMessages((prev) => [...prev, { sender: "bot", component }]);
      return;
    }
    let currentText = "";
    setMessages((prev) => [...prev, { sender: "bot", text: "" }]);
    for (let i = 0; i < text.length; i++) {
      currentText += text[i];
      setMessages((prev) => {
        const updated = [...prev];
        updated[updated.length - 1] = { ...updated[updated.length - 1], text: currentText };
        return updated;
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    if (component) {
      setMessages((prev) => {
        const updated = [...prev];
        updated[updated.length - 1] = { ...updated[updated.length - 1], component };
        return updated;
      });
    }
  };

  const addUserMessage = (text: string, component?: React.ReactNode) => {
    setMessages((prev) => [...prev, { sender: "user", text, component }]);
  };

  useEffect(() => {
    ensureOllamaReady()
      .then((res) => { if (res.status !== "ready") console.info(`AI systems check: ${res.status}`, res.actions_taken); })
      .catch((err) => console.warn("AI systems readiness check failed", err));
  }, []);

  const startChat = async () => {
    const firstName = memberName.split(" ")[0];
    await addBotMessage(
      getRand(RESPONSES.GREETING(firstName)),
      <div className="flex flex-wrap gap-2 mt-3">
        {(Object.keys(CLAIM_TYPE_META) as MarineClaimType[]).map((ct) => (
          <Button key={ct} className="rounded-full font-bold" variant="secondary" onClick={() => handleMarineTypeSelect(ct)}>
            {CLAIM_TYPE_META[ct].label}
          </Button>
        ))}
      </div>
    );
    setStep("ASK_MARINE_TYPE");
  };

  useEffect(() => {
    startChat();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isTyping, photos]);

  const handleMarineTypeSelect = async (ct: MarineClaimType) => {
    addUserMessage(CLAIM_TYPE_META[ct].label);
    updateForm({ claim_type: ct });
    setStep("ASK_LOSS_TYPE");
    await addBotMessage(getRand(RESPONSES.ASK_LOSS_TYPE),
      <div className="flex flex-wrap gap-2 mt-3">
        {CLAIM_TYPE_META[ct].lossTypes.map((lt) => (
          <Button key={lt} className="rounded-full font-bold" variant="secondary" onClick={() => handleLossTypeSelect(lt)}>{lt}</Button>
        ))}
      </div>
    );
  };

  const handleLossTypeSelect = async (lt: string) => {
    addUserMessage(lt);
    updateForm({ loss_type: lt });
    setStep("ASK_FULL_NARRATIVE");
    await addBotMessage(
      `Please describe the incident in detail — ${NARRATIVE_HINTS[formDataRef.current.claim_type]}.`
    );
  };

  // --- MAX-3-QUESTIONS NARRATIVE INTAKE (mirrors ClaimChatbot.tsx's Motor
  // flow) --- One combined narrative question with bracketed hints covering
  // every field the old per-field chains used to ask individually, extracted
  // via assessNarrative()'s generic `extra_fields` mechanism so this domain's
  // own structured fields (vessel speed/heading, shipment quantities, etc)
  // don't need a hardcoded backend schema. At most one live follow-up for
  // whatever's still missing, then straight to coverage check.

  const handleFullNarrativeSubmit = async (val: string) => {
    const combinedNarrative = formDataRef.current.narrative
      ? `${formDataRef.current.narrative}\n\n${val}`
      : val;
    updateForm({ narrative: combinedNarrative, brief_description: combinedNarrative.slice(0, 300) });

    await addBotMessage(getRand(RESPONSES.ANALYZING_NARRATIVE));
    let assessment: { sufficient: boolean; clarifying_question: string | null; extracted_facts?: ExtractedIntakeFacts };
    try {
      assessment = await assessNarrative({
        narrative: combinedNarrative,
        claim_type: formDataRef.current.claim_type,
        round: narrativeClarifyRoundRef.current,
        full_extraction: true,
        extra_fields: EXTRA_FIELDS[formDataRef.current.claim_type],
      });
    } catch (err) {
      console.error("Narrative assessment failed, proceeding with what we have", err);
      assessment = { sufficient: true, clarifying_question: null, extracted_facts: {} };
    }
    narrativeGuessesRef.current = assessment.extracted_facts || {};
    applyExtractedFacts();
    await resolveNarrativeFollowUp(assessment);
  };

  const handleNarrativeFollowupSubmit = async (val: string) => {
    const combinedNarrative = `${formDataRef.current.narrative}\n\n${val}`;
    updateForm({ narrative: combinedNarrative, brief_description: combinedNarrative.slice(0, 300) });
    await addBotMessage(getRand(RESPONSES.ANALYZING_NARRATIVE));
    try {
      const assessment = await assessNarrative({
        narrative: combinedNarrative,
        claim_type: formDataRef.current.claim_type,
        round: narrativeClarifyRoundRef.current,
        full_extraction: true,
        extra_fields: EXTRA_FIELDS[formDataRef.current.claim_type],
      });
      narrativeGuessesRef.current = { ...narrativeGuessesRef.current, ...(assessment.extracted_facts || {}) };
      applyExtractedFacts();
    } catch (err) {
      console.error("Follow-up narrative assessment failed, proceeding with what we have", err);
    }
    proceedToCoverageOrFallback();
  };

  // Pulls every fact the extraction found -- both the fixed date/location/
  // driver/cost set and this claim type's own EXTRA_FIELDS -- straight onto
  // formDataRef so they land regardless of which round they were found in.
  const applyExtractedFacts = () => {
    const f = narrativeGuessesRef.current;
    const relevantKeys = [
      "incident_date", "incident_location", "driver_name", "estimated_cost",
      ...Object.keys(EXTRA_FIELDS[formDataRef.current.claim_type]),
    ];
    const updates: Partial<typeof formDataRef.current> = {};
    for (const key of relevantKeys) {
      const value = (f as Record<string, unknown>)[key];
      if (value != null && value !== "" && key in formDataRef.current) {
        (updates as Record<string, unknown>)[key] = String(value);
      }
    }
    if (Object.keys(updates).length) updateForm(updates);
  };

  const resolveNarrativeFollowUp = async (assessment: { sufficient: boolean; clarifying_question: string | null }) => {
    const missingCritical: string[] = [];
    if (!formDataRef.current.incident_date) missingCritical.push("the exact date it happened");
    if (!formDataRef.current.incident_location) missingCritical.push("where it happened");

    const needsFollowUp = missingCritical.length > 0 || (!assessment.sufficient && !!assessment.clarifying_question);

    if (needsFollowUp && narrativeClarifyRoundRef.current < 1) {
      narrativeClarifyRoundRef.current += 1;
      const parts: string[] = [];
      if (missingCritical.length) parts.push(`could you tell me ${missingCritical.join(", ")}`);
      if (!assessment.sufficient && assessment.clarifying_question) parts.push(assessment.clarifying_question);
      setStep("ASK_NARRATIVE_FOLLOWUP");
      await addBotMessage(getRand(RESPONSES.ASK_NARRATIVE_FOLLOWUP_INTRO) + parts.join(". Also, "));
      return;
    }

    proceedToCoverageOrFallback();
  };

  // Capped at one clarification round -- checkCoverage hard-requires
  // date/location, so this is the last-resort fallback if the claimant still
  // hasn't given them after that one follow-up.
  const proceedToCoverageOrFallback = async () => {
    if (!formDataRef.current.incident_date || !formDataRef.current.incident_location) {
      setStep("ASK_LOCATION_DATE_FALLBACK");
      await addBotMessage("I still need the date and location to check your coverage — please give me both (e.g. \"12 March 2026, Mombasa Port\").");
      return;
    }
    setStep("PROCESSING");
    triggerCoverageCheck();
  };

  const proceedToFinalStep = async () => {
    setStep("ASK_FINAL_STEP");
    await addBotMessage(getRand(RESPONSES.ASK_FINAL_STEP));
  };

  // --- free-text step router ---

  const handleSend = async () => {
    if (!inputValue) return;
    if (speech.listening) speech.stop();
    const val = inputValue;
    setInputValue("");
    addUserMessage(val);

    if (step === "ASK_FULL_NARRATIVE") {
      await handleFullNarrativeSubmit(val);
    } else if (step === "ASK_NARRATIVE_FOLLOWUP") {
      await handleNarrativeFollowupSubmit(val);
    } else if (step === "ASK_LOCATION_DATE_FALLBACK") {
      if (!formDataRef.current.incident_location) updateForm({ incident_location: val });
      if (!formDataRef.current.incident_date) updateForm({ incident_date: format(new Date(), "yyyy-MM-dd") });
      setStep("PROCESSING");
      triggerCoverageCheck();
    }
  };

  // --- API steps ---

  const triggerCoverageCheck = async () => {
    await addBotMessage(getRand(RESPONSES.ANALYZING_COVERAGE));
    const stillLoadingTimer = setTimeout(() => addBotMessage("Still loading..."), 15000);
    try {
      const result = await checkCoverage({
        member_id: formDataRef.current.member_id,
        claim_type: formDataRef.current.claim_type,
        incident_date: formDataRef.current.incident_date,
        incident_location: formDataRef.current.incident_location,
        brief_description: formDataRef.current.brief_description,
      });
      if (result.success && result.coverage_decision === "COVERED") {
        updateForm({ coverage_check_id: result.check_id });
        await addBotMessage(
          result.message,
          <div className="mt-3 space-y-4">
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-[11px] text-emerald-900">
              <div className="flex justify-between items-center mb-3">
                <Badge className="bg-emerald-600">COVERAGE CONFIRMED</Badge>
                <span className="font-mono opacity-60">{result.check_id}</span>
              </div>
              <div className="space-y-1 mb-4 italic">
                {result.reasons.map((r: string, i: number) => <p key={i}>• {r}</p>)}
              </div>
              <div className="grid grid-cols-2 gap-2 pt-3 border-t border-emerald-200">
                <div><p className="opacity-60 uppercase text-[9px] font-black">Policy</p><p className="font-bold">{result.policy_number}</p></div>
                <div><p className="opacity-60 uppercase text-[9px] font-black">Excess</p><p className="font-bold">KES {result.applicable_excess.toLocaleString()}</p></div>
              </div>
            </div>
            <Button className="w-full bg-primary font-bold py-6 shadow-lg shadow-primary/20" onClick={() => fetchPolicyAndConfirm(result.policy_number, result.check_id)}>
              Proceed to Claim Creation
            </Button>
          </div>
        );
      } else {
        await addBotMessage("Coverage Denied",
          <div className="mt-2 bg-destructive/5 border border-destructive/20 rounded-lg p-3 text-xs text-destructive">
            <p className="font-bold mb-2">{result.message}</p>
          </div>
        );
      }
    } catch (e) {
      await addBotMessage("The coverage server is unreachable.");
    } finally {
      clearTimeout(stillLoadingTimer);
    }
  };

  const fetchPolicyAndConfirm = async (policyNum: string, covId: string) => {
    addUserMessage("I want to proceed with the claim.");
    await addBotMessage(getRand(RESPONSES.FETCHING_POLICY));
    try {
      const res = await getMemberPolicies(memberId);
      const match = res.data.find((p: any) => p.policy_number === policyNum) || res.data[0];
      updateForm({ policy_id: match.policy_id });
      const current = formDataRef.current;
      await addBotMessage("Confirm registration details:",
        <div className="mt-3 space-y-4">
          <div className="bg-card border-2 border-primary/10 rounded-xl p-4 text-xs space-y-2">
            <p><strong>Incident Date:</strong> {current.incident_date}</p>
            <p><strong>Location:</strong> {current.incident_location}</p>
            <p className="italic opacity-70">"{current.brief_description}"</p>
          </div>
          <Button className="w-full h-12 bg-primary font-bold" onClick={() => executeCreateClaim(covId, match.policy_id)}>
            Confirm & Create Claim
          </Button>
        </div>
      );
    } catch (e) { await addBotMessage("Policy retrieval error."); }
  };

  const executeCreateClaim = async (covId: string, polId: string) => {
    addUserMessage("Confirm. Create the claim.");
    await addBotMessage(getRand(RESPONSES.CREATING_CLAIM));
    try {
      const current = formDataRef.current;
      const result = await createClaim({
        coverage_check_id: covId,
        member_id: current.member_id,
        policy_id: polId,
        incident_date: current.incident_date,
        incident_location: current.incident_location,
        brief_description: current.brief_description,
        claim_type: current.claim_type,
      });
      if (result.success) {
        updateForm({ claim_id: result.claim_id });
        const hasAssessor = !!result.assessor_assignment?.assigned && !!result.assessor_assignment?.assessor_name;
        await addBotMessage(
          result.message,
          <div className="mt-3 space-y-4">
            <div className="bg-primary text-primary-foreground rounded-xl p-4 shadow-xl">
              <div className="flex justify-between items-start mb-4">
                <div><p className="text-[9px] uppercase font-black opacity-60">Claim ID</p><p className="text-lg font-black">{result.claim_id}</p></div>
                <Badge variant="secondary" className="bg-white/20 text-white border-none">ACTIVE</Badge>
              </div>
              <div className="flex items-center gap-3 bg-white/10 p-3 rounded-lg">
                <Avatar className="size-8 bg-white/20 text-xs flex items-center justify-center font-bold">
                  {hasAssessor ? result.assessor_assignment.assessor_name[0] : "?"}
                </Avatar>
                <div>
                  <p className="text-[10px] opacity-70">Assigned Assessor</p>
                  <p className="text-xs font-bold">{hasAssessor ? result.assessor_assignment.assessor_name : "Pending assignment"}</p>
                </div>
              </div>
            </div>
            <Button className="w-full bg-primary py-6 font-bold" onClick={() => { addUserMessage("Moving to final step."); proceedToFinalStep(); }}>
              Continue
            </Button>
          </div>
        );
      } else {
        await addBotMessage("We couldn't register your claim just now. Please try again in a moment, or contact us if it keeps happening.");
      }
    } catch (e) { await addBotMessage("Claim registration failed."); }
  };

  // Everything captured through the type-specific chain, packaged for the
  // business rules engine (vessel_id/navigation_zone/shipment_id/
  // vehicle_reg/driver_name/transporter_name) plus the extra
  // physics-relevant facts kept alongside for the future reconstruction
  // pass and for the assessor to read directly rather than having to dig
  // through narrative prose.
  const buildStructuredDetails = (): Record<string, string> => {
    const c = formDataRef.current;
    const details: Record<string, string> = { incident_datetime: c.incident_date, loss_type: c.loss_type };
    if (c.claim_type === "marine_hull") {
      if (c.vessel_id) details.vessel_id = c.vessel_id;
      if (c.navigation_zone) details.navigation_zone = c.navigation_zone;
      // Fallback source for BR-LOC-004's polygon containment check when no
      // AIS track gets uploaded later -- business_rules.py prefers the
      // track's own position when one exists, so this is skippable at
      // intake without losing the check entirely.
      if (c.incident_lat) details.incident_lat = c.incident_lat;
      if (c.incident_lon) details.incident_lon = c.incident_lon;
      if (c.vessel_speed_knots) details.vessel_speed_knots = c.vessel_speed_knots;
      if (c.vessel_heading) details.vessel_heading = c.vessel_heading;
      if (c.sea_state) details.sea_state = c.sea_state;
      if (c.other_vessel_involved) details.other_vessel_involved = c.other_vessel_involved;
      if (c.other_vessel_details) details.other_vessel_details = c.other_vessel_details;
      if (c.other_vessel_speed_knots) details.other_vessel_speed_knots = c.other_vessel_speed_knots;
      if (c.other_vessel_heading) details.other_vessel_heading = c.other_vessel_heading;
      if (c.point_of_impact) details.point_of_impact = c.point_of_impact;
      if (c.water_depth_m) details.water_depth_m = c.water_depth_m;
      if (c.tide_state) details.tide_state = c.tide_state;
      if (c.damage_location) details.damage_location = c.damage_location;
    } else if (c.claim_type === "marine_cargo") {
      if (c.shipment_id) details.shipment_id = c.shipment_id;
      if (c.quantity_documented) details.quantity_documented = c.quantity_documented;
      if (c.quantity_received) details.quantity_received = c.quantity_received;
      if (c.seal_intact) details.seal_intact = c.seal_intact;
    } else {
      if (c.vehicle_reg) details.vehicle_reg = c.vehicle_reg;
      if (c.driver_name) details.driver_name = c.driver_name;
      if (c.transporter_name) details.transporter_name = c.transporter_name;
      if (c.vehicle_speed_kmh) details.vehicle_speed_kmh = c.vehicle_speed_kmh;
      if (c.road_conditions) details.road_conditions = c.road_conditions;
      if (c.other_vehicle_involved) details.other_vehicle_involved = c.other_vehicle_involved;
      if (c.other_vehicle_position) details.other_vehicle_position = c.other_vehicle_position;
      if (c.overturn_cause) details.overturn_cause = c.overturn_cause;
    }
    return details;
  };

  const handleFinalSubmit = async (selectedPhotos: File[]) => {
    addUserMessage(
      selectedPhotos.length > 0 ? `Uploading ${selectedPhotos.length} photos and submitting report.` : "Submitting report -- no photos attached.",
      <div className="grid grid-cols-2 gap-2 mt-2">
        {selectedPhotos.map((f, i) => (
          <div key={i} className="text-[9px] bg-white/10 p-1 rounded border border-white/20 overflow-hidden text-ellipsis whitespace-nowrap">{f.name}</div>
        ))}
      </div>
    );

    setStep("FINALIZING");
    setPhotos([]);
    await addBotMessage(getRand(RESPONSES.SUBMITTING));

    try {
      const current = formDataRef.current;
      const result = await submitMemberClaim({
        claim_id: current.claim_id,
        member_id: current.member_id,
        narrative: current.narrative,
        estimated_cost: Number(current.estimated_cost),
        location: current.incident_location,
        incident_date: current.incident_date,
        photos: selectedPhotos,
        structured_details: buildStructuredDetails(),
      });

      if (result.success) {
        for (const doc of stagedDocs) {
          try {
            await uploadDocument({ claimId: current.claim_id, party: "member", documentType: doc.documentType, uploaderId: current.member_id, file: doc.file });
          } catch { /* best-effort */ }
        }
        if (stagedTracking) {
          try {
            await uploadTrackingData({
              claimId: current.claim_id, party: "member",
              dataType: current.claim_type === "marine_hull" ? "ais_gps" : current.claim_type === "goods_in_transit" ? "telematics" : "temperature_log",
              uploaderId: current.member_id, file: stagedTracking,
            });
          } catch { /* best-effort */ }
        }

        await addBotMessage(
          result.message,
          <div className="mt-4 space-y-4">
            <div className="bg-emerald-600 text-white rounded-2xl p-5 shadow-2xl">
              <p className="text-[10px] uppercase font-black opacity-70">Reference Number</p>
              <h3 className="text-2xl font-black mb-6">{result.reference_number}</h3>
            </div>
            <Button variant="outline" className="w-full py-6 font-bold" onClick={() => navigate("/member/dashboard")}>
              Return to Dashboard
            </Button>
          </div>
        );
        setStep("FINISHED");
      }
    } catch (e) { await addBotMessage("Submission error."); }
  };

  return (
    <MemberLayout>
      <div className="flex flex-col h-[calc(100vh-64px)] bg-background">
        <div className="px-6 py-3 border-b bg-card flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className={`size-2 rounded-full animate-pulse ${step === "FINISHED" ? "bg-emerald-500" : "bg-primary"}`}></div>
            <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Marine Claim -- Xenova Agentic AI</span>
          </div>
        </div>

        <ScrollArea className="flex-1 p-4 md:p-8">
          <div className="max-w-2xl mx-auto space-y-6">
            {messages.map((m, i) => (
              <div key={i} className={`flex ${m.sender === "bot" ? "justify-start" : "justify-end"} gap-3`}>
                {m.sender === "bot" && (
                  <Avatar className="size-8 bg-primary text-primary-foreground flex items-center justify-center">
                    <span className="material-symbols-outlined text-sm">psychology</span>
                  </Avatar>
                )}
                <div className={`max-w-[85%] rounded-2xl px-5 py-3 shadow-sm ${m.sender === "bot" ? "bg-card text-foreground border border-primary/10" : "bg-primary text-primary-foreground shadow-primary/20"}`}>
                  {m.text && <p className="text-sm leading-relaxed whitespace-pre-wrap">{m.text}</p>}
                  {m.component}
                </div>
              </div>
            ))}

            {step === "ASK_FINAL_STEP" && (
              <div className="flex justify-start gap-3">
                <Avatar className="size-8 bg-primary text-primary-foreground flex items-center justify-center"><span className="material-symbols-outlined text-sm">psychology</span></Avatar>
                <div className="bg-card border rounded-2xl p-5 w-full max-w-[85%] shadow-lg">
                  <label className="text-[10px] text-muted-foreground mb-1 block">Estimated claim value (KES)</label>
                  <Input
                    type="number"
                    className="mb-4"
                    placeholder="e.g. 500000"
                    value={finalCostInput}
                    onChange={(e) => setFinalCostInput(e.target.value)}
                  />

                  <label className="text-[10px] text-muted-foreground mb-1 block">Photos of the damage / affected cargo or vessel</label>
                  <Input
                    type="file" multiple accept="image/*" className="mb-4"
                    onChange={(e) => {
                      const newFiles = Array.from(e.target.files || []);
                      setPhotos((prev) => {
                        const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}`));
                        const toAdd = newFiles.filter((f) => !existingKeys.has(`${f.name}:${f.size}`));
                        return [...prev, ...toAdd];
                      });
                      e.target.value = "";
                    }}
                  />
                  {photos.length > 0 && (
                    <div className="grid grid-cols-4 gap-2 mb-4">
                      {photos.map((f, i) => (
                        <div key={`${f.name}-${f.size}-${i}`} className="relative aspect-square bg-muted rounded border text-[8px] p-1 flex items-center justify-center text-center overflow-hidden">
                          {f.name}
                          <button type="button" onClick={() => setPhotos((prev) => prev.filter((_, pi) => pi !== i))} className="absolute -top-1.5 -right-1.5 size-4 rounded-full bg-destructive text-white flex items-center justify-center text-[9px] leading-none" title="Remove this photo">
                            <span className="material-symbols-outlined text-[11px]">close</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="border-t pt-4 mt-2 mb-2 space-y-3">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Supporting Documents (optional)</p>
                    <div className="flex flex-wrap gap-1.5">
                      {DOCUMENT_TYPES.map((t) => (
                        <button
                          key={t.value} type="button" onClick={() => setPendingDocType(t.value)}
                          className={`text-[9px] font-bold uppercase px-2 py-1 rounded-lg border transition-colors ${pendingDocType === t.value ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground"}`}
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                    <Input
                      type="file" accept="image/*,application/pdf" className="text-xs"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) setStagedDocs((prev) => [...prev, { file: f, documentType: pendingDocType }]);
                        e.target.value = "";
                      }}
                    />
                    {stagedDocs.length > 0 && (
                      <div className="space-y-1">
                        {stagedDocs.map((d, i) => (
                          <div key={i} className="flex items-center justify-between text-[10px] bg-muted/30 rounded px-2 py-1.5">
                            <span className="font-medium truncate">{d.file.name}</span>
                            <button type="button" onClick={() => setStagedDocs((prev) => prev.filter((_, pi) => pi !== i))} className="text-destructive shrink-0 ml-2">
                              <span className="material-symbols-outlined text-[13px]">close</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="border-t pt-4 mt-2 mb-2 space-y-2">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
                      {formData.claim_type === "marine_hull" ? "AIS / GPS Track (optional)" : formData.claim_type === "goods_in_transit" ? "Telematics Log (optional)" : "Temperature Log (optional)"}
                    </p>
                    <Input type="file" accept=".csv,text/csv" className="text-xs" onChange={(e) => setStagedTracking(e.target.files?.[0] || null)} />
                    {stagedTracking && <p className="text-[10px] text-emerald-600">{stagedTracking.name}</p>}
                  </div>

                  <Button
                    className="w-full bg-primary font-bold py-6 mt-2"
                    disabled={isTyping || !finalCostInput}
                    onClick={() => { updateForm({ estimated_cost: finalCostInput }); handleFinalSubmit(photos); }}
                  >
                    Submit Claim
                  </Button>
                </div>
              </div>
            )}

            {isTyping && <div className="p-2 bg-muted w-12 rounded-full text-center text-xs animate-pulse ml-11">...</div>}
            <div ref={scrollRef} />
          </div>
        </ScrollArea>

        <div className="p-4 border-t bg-card">
          <div className="max-w-2xl mx-auto">
            {speech.listening && (
              <p className="text-xs text-primary font-medium mb-1.5 flex items-center gap-1.5 animate-pulse">
                <span className="material-symbols-outlined text-[14px]">graphic_eq</span>
                Recording... tap the mic again when you're done
              </p>
            )}
            {speech.transcribing && (
              <p className="text-xs text-muted-foreground font-medium mb-1.5 flex items-center gap-1.5">
                <span className="material-symbols-outlined text-[14px] animate-spin">progress_activity</span>
                Transcribing...
              </p>
            )}
            {speech.error && !speech.listening && !speech.transcribing && (
              <p className="text-xs text-destructive font-medium mb-1.5">{speech.error}</p>
            )}
            <div className="flex gap-3 items-end">
              {(() => {
                const buttonOnlySteps = [
                  "ASK_MARINE_TYPE", "ASK_LOSS_TYPE", "ASK_FINAL_STEP", "FINISHED", "PROCESSING", "FINALIZING",
                ];
                const inputDisabled = buttonOnlySteps.includes(step);
                return (
                  <>
                    <Textarea
                      ref={inputRef}
                      className="flex-1 min-h-12 max-h-40 resize-none py-3 overflow-y-auto"
                      rows={1}
                      placeholder="Type or tap the mic to talk..."
                      value={inputValue}
                      onChange={(e) => setInputValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          handleSend();
                        }
                      }}
                      disabled={inputDisabled}
                    />
                    {speech.supported && (
                      <Button
                        type="button"
                        variant={speech.listening ? "default" : "outline"}
                        className={`size-12 rounded-full shrink-0 ${speech.listening ? "bg-destructive hover:bg-destructive/90 text-destructive-foreground" : ""}`}
                        onClick={() => (speech.listening ? speech.stop() : speech.start())}
                        disabled={inputDisabled || speech.transcribing}
                        title={speech.listening ? "Stop recording" : "Speak your answer"}
                      >
                        <span className="material-symbols-outlined">{speech.listening ? "stop" : "mic"}</span>
                      </Button>
                    )}
                    <Button className="size-12 rounded-full shrink-0" onClick={handleSend} disabled={!inputValue}>
                      <span className="material-symbols-outlined">send</span>
                    </Button>
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      </div>
    </MemberLayout>
  );
}
