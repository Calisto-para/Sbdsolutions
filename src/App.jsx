import { useEffect } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { AuthProvider } from "./context/AuthContext";
import Layout from "./components/Layout";
import RouteMeta from "./components/RouteMeta";
import PwaInstall from "./components/PwaInstall";
import CookieConsent from "./components/CookieConsent";
import { listenForPushNavigation } from "./lib/push";
import Home from "./pages/Home";
import Services from "./pages/Services";
import Pricing from "./pages/Pricing";
import Products from "./pages/Products";
import Projects from "./pages/Projects";
import About from "./pages/About";
import Clients from "./pages/Clients";
import Reviews from "./pages/Reviews";
import WriteReview from "./pages/WriteReview";
import Contact from "./pages/Contact";
import StartProject from "./pages/StartProject";
import PrivacyPolicy from "./pages/legal/PrivacyPolicy";
import TermsOfService from "./pages/legal/TermsOfService";
import CookiePolicy from "./pages/legal/CookiePolicy";
import BillingPolicy from "./pages/legal/BillingPolicy";
import AcceptableUsePolicy from "./pages/legal/AcceptableUsePolicy";
import NotFound from "./pages/NotFound";
import Register from "./pages/auth/Register";
import Login from "./pages/auth/Login";
import ForgotPassword from "./pages/auth/ForgotPassword";
import ResetPassword from "./pages/auth/ResetPassword";
import VerifyEmail from "./pages/auth/VerifyEmail";
import AcceptInvite from "./pages/auth/AcceptInvite";
import Dashboard from "./pages/dashboard/Dashboard";
import Admin from "./pages/admin/Admin";

/* Old .html addresses still resolve, in-app, to the clean routes. */
/* A notification tap opens its conversation inside the running app instead of
   reloading the shell. The worker posts the app-relative link it received. */
function PushNavigationBridge() {
  const navigate = useNavigate();
  useEffect(() => listenForPushNavigation((link) => navigate(link)), [navigate]);
  return null;
}

const LEGACY = {
  "/index.html": "/",
  "/src/index.html": "/",
  "/services.html": "/services",
  "/pricing.html": "/pricing",
  "/projects.html": "/projects",
  "/about.html": "/about",
  "/who-we-help.html": "/who-we-help",
  "/contact.html": "/contact",
  "/start-a-project.html": "/start-a-project",
  "/register.html": "/register",
  "/login.html": "/login",
  "/forgot-password.html": "/forgot-password",
  "/reset-password.html": "/reset-password",
  "/verify-email.html": "/verify-email",
  "/accept-invite.html": "/accept-invite",
  "/dashboard.html": "/dashboard",
  "/privacy-policy.html": "/privacy-policy",
  "/terms-of-service.html": "/terms-of-service",
  "/cookie-policy.html": "/cookie-policy",
  "/subscription-policy.html": "/billing-policy",
  "/acceptable-use-policy.html": "/acceptable-use-policy",
};

export default function App() {
  return (
    <AuthProvider>
      <RouteMeta />
      <PushNavigationBridge />
      <PwaInstall />
      <CookieConsent />
      <Routes>
        {Object.entries(LEGACY).map(([from, to]) => (
          <Route key={from} path={from} element={<Navigate to={to} replace />} />
        ))}

        {/* The subscription policy merged into the billing policy. Old links
            keep working and land on the merged page. */}
        <Route path="subscription-policy" element={<Navigate to="/billing-policy" replace />} />

        <Route path="register" element={<Register />} />
        <Route path="login" element={<Login />} />
        <Route path="forgot-password" element={<ForgotPassword />} />
        <Route path="reset-password" element={<ResetPassword />} />
        <Route path="verify-email" element={<VerifyEmail />} />
        <Route path="accept-invite" element={<AcceptInvite />} />
        <Route path="dashboard" element={<Dashboard />} />

        {/* Unlisted operator area: no page links to it. */}
        <Route path="admin" element={<Admin />} />

        <Route element={<Layout />}>
          <Route index element={<Home />} />
          <Route path="services" element={<Services />} />
          <Route path="pricing" element={<Pricing />} />
          <Route path="products" element={<Products />} />
          <Route path="projects" element={<Projects />} />
          <Route path="about" element={<About />} />
          <Route path="who-we-help" element={<Clients />} />
          <Route path="reviews" element={<Reviews />} />
          {/* The emailed project review link. No sign-in: the token is the credential. */}
          <Route path="review/:token" element={<WriteReview />} />
          <Route path="contact" element={<Contact />} />
          <Route path="start-a-project" element={<StartProject />} />
          <Route path="privacy-policy" element={<PrivacyPolicy />} />
          <Route path="terms-of-service" element={<TermsOfService />} />
          <Route path="cookie-policy" element={<CookiePolicy />} />
          <Route path="billing-policy" element={<BillingPolicy />} />
          <Route path="acceptable-use-policy" element={<AcceptableUsePolicy />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </AuthProvider>
  );
}
