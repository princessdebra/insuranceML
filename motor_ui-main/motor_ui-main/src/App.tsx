import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes, useNavigate } from "react-router-dom";
import RequireRole from "./components/auth/RequireRole";
import ChangePassword from "./pages/ChangePassword";
import { setAuthRedirect } from "./lib/apiClient";
import { bootstrapSession, purgeLegacyIdentity } from "./lib/session";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AnalystHub, AssessorHub, RepairShopHub, SiuHub } from "./components/hub/RoleHub";
import SiuLogin from "./pages/SiuLogin";
import ActuaryLogin from "./pages/ActuaryLogin";
import ReservingDashboard from "./pages/ReservingDashboard";
import RepairShopLogin from "./pages/RepairShopLogin";
import RepairShopDashboard from "./pages/RepairShopDashboard";
import { AnalystMessages, RepairShopMessages, SiuMessages } from "./pages/HubMessages";
import LandingPage from "./pages/LandingPage";
import MemberLogin from "./pages/MemberLogin";
import MemberDashboard from "./pages/MemberDashboard";
import MemberPolicies from "./pages/MemberPolicies";
import CoverageCheck from "./pages/CoverageCheck";
import ClaimCreation from "./pages/ClaimCreation";
import ClaimSubmission from "./pages/ClaimSubmission";
import MemberClaimDetails from "./pages/MemberClaimDetails";
import AnalystLogin from "./pages/AnalystLogin";
import AnalystDashboard from "./pages/AnalystDashboard";
import AnalystClaimIntake from "./pages/AnalystClaimIntake";
import AnalystClaimFormUpload from "./pages/AnalystClaimFormUpload";
import AnalystMarineClaimForm from "./pages/AnalystMarineClaimForm";
import AnalystClaimPhotos from "./pages/AnalystClaimPhotos";
import AnalystClaimReport from "./pages/AnalystClaimReport";
import AnalystAllClaims from "./pages/AnalystAllClaims";
import AnalystSettings from "./pages/AnalystSettings";
import AssessorLogin from "./pages/AssessorLogin";
import AssessorDashboard from "./pages/AssessorDashboard";
import AssessorClaimDetails from "./pages/AssessorClaimDetails";
import StartInspection from "./pages/StartInspection";
import RepairShopSubmission from "./pages/RepairShopSubmission";
import AdminLogin from "./pages/AdminLogin";
import AdminDashboard from "./pages/AdminDashboard";
import AdminAIIntelligence from "./pages/AdminAIIntelligence";
import AdminSettings from "./pages/AdminSettings";
import AdminClaimReport from "./pages/AdminClaimReport";
import NotFound from "./pages/NotFound";
import ClaimChatbot from "./pages/ClaimChatbot";
import DomesticClaimChatbot from "./pages/DomesticClaimChatbot";
import MarineClaimChatbot from "./pages/MarineClaimChatbot";
import StartInspectionChatbot from "./pages/StartInspection";
import RepairShopChatbot from "./pages/RepairShopSubmission";

/** Wires the non-React session/API layer to the router and restores the session after a page reload. */
function AuthBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    purgeLegacyIdentity(); // identity used to live in localStorage; it carried no proof, so it is deleted, never read
    setAuthRedirect((path, opts) => navigate(path, { replace: true, state: opts?.reason === "expired" ? { expired: true } : undefined }));
    void bootstrapSession();
  }, [navigate]);
  return null;
}

const queryClient = new QueryClient();

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <AuthBridge />
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/change-password" element={<ChangePassword />} />

          {/* Member portal */}
          <Route path="/member/login" element={<MemberLogin />} />
          <Route element={<RequireRole role="member" />}>
            <Route path="/member/dashboard" element={<MemberDashboard />} />
            <Route path="/member/policies" element={<MemberPolicies />} />
            <Route path="/member/coverage-check" element={<ClaimChatbot />} />
            <Route path="/member/file-domestic-claim" element={<DomesticClaimChatbot />} />
            <Route path="/member/file-marine-claim" element={<MarineClaimChatbot />} />
            <Route path="/member/claim-creation" element={<ClaimCreation />} />
            <Route path="/member/claim-submission" element={<ClaimSubmission />} />
            <Route path="/member/claim/:claimId" element={<MemberClaimDetails />} />
          </Route>

          {/* Analyst portal */}
          <Route path="/analyst/login" element={<AnalystLogin />} />
          <Route element={<RequireRole role="analyst" />}>
            <Route element={<AnalystHub />}>
              <Route path="/analyst/dashboard" element={<AnalystDashboard />} />
              <Route path="/analyst/file-claim" element={<AnalystClaimIntake />} />
              <Route path="/analyst/upload-claim-form" element={<AnalystClaimFormUpload />} />
              <Route path="/analyst/file-marine-claim" element={<AnalystMarineClaimForm />} />
              <Route path="/analyst/claim/:claimId/photos" element={<AnalystClaimPhotos />} />
              <Route path="/analyst/claim/:claimId" element={<AnalystClaimReport />} />
              <Route path="/analyst/claims" element={<AnalystAllClaims />} />
              <Route path="/analyst/reserving" element={<ReservingDashboard portal="analyst" />} />
              <Route path="/analyst/messages" element={<AnalystMessages />} />
              <Route path="/analyst/messages/:threadId" element={<AnalystMessages />} />
              <Route path="/analyst/settings" element={<AnalystSettings />} />
            </Route>
          </Route>

          {/* Assessor portal */}
          <Route path="/assessor/login" element={<AssessorLogin />} />
          <Route element={<RequireRole role="assessor" />}>
            <Route element={<AssessorHub />}>
              <Route path="/assessor/dashboard" element={<AssessorDashboard />} />
              <Route path="/assessor/claim/:claimId" element={<AssessorClaimDetails />} />
              <Route path="/assessor/start-inspection/:claimId" element={<StartInspectionChatbot />} />
            </Route>
          </Route>

          {/* Reserving / actuary portal */}
          <Route path="/actuary/login" element={<ActuaryLogin />} />
          <Route element={<RequireRole role="actuary" />}>
            <Route path="/actuary/reserving" element={<ReservingDashboard portal="actuary" />} />
          </Route>

          {/* SIU portal */}
          <Route path="/siu/login" element={<SiuLogin />} />
          <Route element={<RequireRole role="siu" />}>
            <Route element={<SiuHub />}>
              <Route path="/siu/messages" element={<SiuMessages />} />
              <Route path="/siu/messages/:threadId" element={<SiuMessages />} />
              <Route path="/siu/claim/:claimId" element={<AnalystClaimReport portal="siu" />} />
            </Route>
          </Route>

          {/* Repair shop portal */}
          <Route path="/repair-shop/login" element={<RepairShopLogin />} />
          <Route element={<RequireRole role="repair_shop" />}>
            <Route element={<RepairShopHub />}>
              <Route path="/repair-shop/dashboard" element={<RepairShopDashboard />} />
              <Route path="/repair-shop/messages" element={<RepairShopMessages />} />
              <Route path="/repair-shop/messages/:threadId" element={<RepairShopMessages />} />
              <Route path="/repair-shop/:claimId" element={<RepairShopChatbot />} />
            </Route>
          </Route>

          {/* Admin portal */}
          <Route path="/admin/login" element={<AdminLogin />} />
          <Route element={<RequireRole role="admin" />}>
            <Route path="/admin/dashboard" element={<AdminDashboard />} />
            <Route path="/admin/ai-intelligence" element={<AdminAIIntelligence />} />
            <Route path="/admin/settings" element={<AdminSettings />} />
            <Route path="/admin/claim/:claimId" element={<AdminClaimReport />} />
          </Route>

          <Route path="*" element={<NotFound />} />
        </Routes>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
