import localFont from "next/font/local";
import "./globals.css";

const sans = localFont({ src: "./fonts/geist-latin.woff2", variable: "--font-sans", display: "swap" });

export const metadata = { title: "Fidelity Next app" };

export default function RootLayout({ children }) {
  return (
    <html lang="en" className={sans.variable}>
      <body>
        <nav data-testid="nav">
          <a href="/">Home</a> <a href="/products/alpha">Alpha</a>
        </nav>
        {children}
      </body>
    </html>
  );
}
