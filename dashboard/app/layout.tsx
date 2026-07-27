import type { ReactNode } from "react";
import "./globals.css";

export const metadata = {
  title: "Firecracker Live Migration",
  description: "A running microVM moving between regions",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* oat.ink — minimal semantic HTML/CSS library */}
        <link rel="stylesheet" href="https://unpkg.com/@knadh/oat/oat.min.css" />
        <script src="https://unpkg.com/@knadh/oat/oat.min.js" defer />
      </head>
      <body>{children}</body>
    </html>
  );
}
