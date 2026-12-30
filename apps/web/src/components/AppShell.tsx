import type { ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "./AuthContext";

export function AppShell({ children }: { children: ReactNode }) {
  const { user, signOut } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  async function handleLogout() {
    await signOut();
    navigate("/login");
  }

  return (
    <div className="min-h-screen bg-white text-gray-900">
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <Link
            to="/"
            className="flex items-center gap-2 text-lg font-bold tracking-tight text-green-900"
          >
            <span
              aria-hidden="true"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-green-900 text-sm font-bold text-white"
            >
              P
            </span>
            <span>Pramaan</span>
          </Link>

          {user && (
            <nav className="flex flex-wrap items-center gap-2">
              <Link
                to="/"
                className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium ${
                  location.pathname === "/"
                    ? "bg-green-900 text-white"
                    : "bg-gray-100 text-gray-800 hover:bg-gray-200"
                }`}
              >
                <span aria-hidden="true">📄</span>
                <span>Bills</span>
              </Link>
              <Link
                to="/upload"
                className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium ${
                  location.pathname === "/upload"
                    ? "bg-green-900 text-white"
                    : "bg-gray-100 text-gray-800 hover:bg-gray-200"
                }`}
              >
                <span aria-hidden="true">⬆️</span>
                <span>Upload</span>
              </Link>
              <Link
                to="/products"
                className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium ${
                  location.pathname === "/products"
                    ? "bg-green-900 text-white"
                    : "bg-gray-100 text-gray-800 hover:bg-gray-200"
                }`}
              >
                <span aria-hidden="true">📦</span>
                <span>Products</span>
              </Link>
              {user.role === "owner" && (
                <Link
                  to="/spend"
                  className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium ${
                    location.pathname === "/spend"
                      ? "bg-green-900 text-white"
                      : "bg-gray-100 text-gray-800 hover:bg-gray-200"
                  }`}
                >
                  <span aria-hidden="true">📊</span>
                  <span>Spend</span>
                </Link>
              )}
              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-50"
              >
                <span aria-hidden="true">🚪</span>
                <span>Log out</span>
              </button>
            </nav>
          )}
        </div>
        {user && (
          <div className="border-t border-gray-100 bg-gray-50 px-4 py-1.5 text-xs text-gray-600">
            <div className="mx-auto flex max-w-4xl items-center justify-between">
              <span>{user.email}</span>
              <span className="rounded bg-gray-200 px-2 py-0.5 font-medium capitalize text-gray-800">
                {user.role}
              </span>
            </div>
          </div>
        )}
      </header>

      <main className="mx-auto max-w-4xl px-4 py-6">{children}</main>
    </div>
  );
}
