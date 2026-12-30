import { type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { AppShell } from "./components/AppShell";
import { AuthProvider, useAuth } from "./components/AuthContext";
import { BillsListPage } from "./pages/BillsListPage";
import { BillReviewPage } from "./pages/BillReviewPage";
import { ChangePasswordPage } from "./pages/ChangePasswordPage";
import { LoginPage } from "./pages/LoginPage";
import { ProductsPage } from "./pages/ProductsPage";
import { SignupPage } from "./pages/SignupPage";
import { SpendPage } from "./pages/SpendPage";
import { UploadPage } from "./pages/UploadPage";

function RequireAuth({
  children,
  allowMustChangePassword = false,
  ownerOnly = false,
}: {
  children: ReactNode;
  allowMustChangePassword?: boolean;
  ownerOnly?: boolean;
}) {
  const { user, loading } = useAuth();
  if (loading) {
    return <div className="py-12 text-center text-sm text-gray-600">Loading...</div>;
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  if (user.mustChangePassword && !allowMustChangePassword) {
    return <Navigate to="/change-password" replace />;
  }
  if (ownerOnly && user.role !== "owner") {
    return <Navigate to="/" replace />;
  }
  return <>{children}</>;
}

export function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <AppShell>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/signup" element={<SignupPage />} />
            <Route
              path="/change-password"
              element={
                <RequireAuth allowMustChangePassword>
                  <ChangePasswordPage />
                </RequireAuth>
              }
            />
            <Route
              path="/"
              element={
                <RequireAuth>
                  <BillsListPage />
                </RequireAuth>
              }
            />
            <Route
              path="/upload"
              element={
                <RequireAuth>
                  <UploadPage />
                </RequireAuth>
              }
            />
            <Route
              path="/bills/:id"
              element={
                <RequireAuth>
                  <BillReviewPage />
                </RequireAuth>
              }
            />
            <Route
              path="/products"
              element={
                <RequireAuth>
                  <ProductsPage />
                </RequireAuth>
              }
            />
            <Route
              path="/spend"
              element={
                <RequireAuth ownerOnly>
                  <SpendPage />
                </RequireAuth>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </AppShell>
      </AuthProvider>
    </BrowserRouter>
  );
}
