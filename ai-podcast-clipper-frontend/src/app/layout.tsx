import "~/styles/globals.css";

import { type Metadata } from "next";
import { Geist } from "next/font/google";

export const metadata: Metadata = {
  title: {
    default: "Clipper Studio",
    template: "%s · Clipper Studio",
  },
  description:
    "Turn long recordings into short, caption-ready clips. Every cut is reviewed and approved before it renders.",
};

const geist = Geist({
  subsets: ["latin"],
  variable: "--font-geist-sans",
  display: "swap",
});

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`dark ${geist.variable}`}>
      <body className="min-h-svh">{children}</body>
    </html>
  );
}
