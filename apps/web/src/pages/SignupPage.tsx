import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../components/AuthContext";
import type { AuthSession, Sector } from "../lib/auth";

export function SignupPage() {
  const { setSession } = useAuth();
  const navigate = useNavigate();
  const [shopName, setShopName] = useState("");
  const [sector, setSector] = useState<Sector>("kirana");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/v1/auth/signup", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shopName, sector, email, password }),
      });
      const data = (await res.json()) as AuthSession & { error?: string };
      if (!res.ok) {
        setError(data.error ?? "Signup failed");
        return;
      }
      setSession(data);
      navigate("/");
    } catch {
      setError("Network error. Please check your connection.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-md pt-6">
      <div className="mb-6 text-center">
        <div className="mx-auto mb-3 inline-flex h-12 w-12 items-center justify-center rounded-xl bg-green-900 text-xl font-bold text-white">
          P
        </div>
        <h1 className="text-2xl font-bold text-gray-900">Create your Pramaan shop</h1>
        <p className="mt-1 text-sm text-gray-600">
          Set up your shop account in under a minute
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-4 rounded-xl border border-gray-200 bg-white p-5 shadow-sm"
      >
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
          >
            <span aria-hidden="true">⚠️</span>
            <span>{error}</span>
          </div>
        )}

        <div>
          <label
            htmlFor="signup-shop"
            className="mb-1 block text-sm font-medium text-gray-800"
          >
            Shop name
          </label>
          <input
            id="signup-shop"
            type="text"
            required
            value={shopName}
            onChange={(e) => setShopName(e.target.value)}
            className="min-h-[44px] w-full rounded-lg border border-gray-300 px-3 py-2 text-base text-gray-900 focus:border-green-900 focus:outline-none"
            placeholder="Sharma Kirana Store"
          />
        </div>

        <div>
          <label
            htmlFor="signup-sector"
            className="mb-1 block text-sm font-medium text-gray-800"
          >
            Shop type
          </label>
          <select
            id="signup-sector"
            value={sector}
            onChange={(e) => setSector(e.target.value as Sector)}
            className="min-h-[44px] w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-base text-gray-900 focus:border-green-900 focus:outline-none"
          >
            <option value="kirana">Kirana / General Store</option>
            <option value="pharmacy">Pharmacy / Medical</option>
            <option value="hardware">Hardware</option>
          </select>
        </div>

        <div>
          <label
            htmlFor="signup-email"
            className="mb-1 block text-sm font-medium text-gray-800"
          >
            Owner email
          </label>
          <input
            id="signup-email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="min-h-[44px] w-full rounded-lg border border-gray-300 px-3 py-2 text-base text-gray-900 focus:border-green-900 focus:outline-none"
            placeholder="owner@shop.in"
          />
        </div>

        <div>
          <label
            htmlFor="signup-password"
            className="mb-1 block text-sm font-medium text-gray-800"
          >
            Password (min 8 characters)
          </label>
          <input
            id="signup-password"
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="min-h-[44px] w-full rounded-lg border border-gray-300 px-3 py-2 text-base text-gray-900 focus:border-green-900 focus:outline-none"
            placeholder="At least 8 characters"
          />
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="min-h-[44px] w-full rounded-lg bg-green-900 px-4 py-2.5 text-base font-semibold text-white hover:bg-green-800 disabled:opacity-60"
        >
          {submitting ? "Creating shop..." : "Create shop account"}
        </button>

        <p className="text-center text-sm text-gray-600">
          Already have an account?{" "}
          <Link to="/login" className="font-semibold text-green-900 underline">
            Sign in
          </Link>
        </p>
      </form>
    </div>
  );
}
