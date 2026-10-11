// The per-request CSP nonce. entry.server.tsx creates it and sets the
// Content-Security-Policy header; root.tsx puts it on Remix's inline scripts.
import { createContext, useContext } from "react";

export const NonceContext = createContext<string | undefined>(undefined);
export const useNonce = () => useContext(NonceContext);
