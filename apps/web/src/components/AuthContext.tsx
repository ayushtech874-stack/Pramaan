import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import {
  getMemorySession,
  logoutSession,
  refreshSessionSingleFlight,
  setMemorySession,
  type AuthSession,
  type AuthUser,
} from "../lib/auth";

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  setSession: (session: AuthSession | null) => void;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(
    () => getMemorySession()?.user ?? null
  );
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    refreshSessionSingleFlight()
      .then((session) => {
        if (active) {
          setUser(session?.user ?? null);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const setSession = useCallback((session: AuthSession | null) => {
    setMemorySession(session);
    setUser(session?.user ?? null);
  }, []);

  const signOut = useCallback(async () => {
    await logoutSession();
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, setSession, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}
