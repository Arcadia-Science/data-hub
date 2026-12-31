import { HomeLayout } from "fumadocs-ui/layouts/home";
import { Geist_Mono } from "next/font/google";
import { LandingContainer } from "@/components/landing/landing-container";
import { LandingFooter } from "@/components/landing/landing-footer";
import { LandingHeader } from "@/components/landing/landing-header";
import { LandingMotion } from "@/components/landing/landing-motion-start";
import { baseOptions } from "@/lib/layout.shared";

// The web app's monospace font, for the landing page only. Tailwind's
// `font-mono` class reads this variable.
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-mono" });

export default function Layout({ children }: LayoutProps<"/docs">) {
  return (
    <HomeLayout
      {...baseOptions()}
      className={geistMono.variable}
      slots={{ container: LandingContainer, header: LandingHeader }}
    >
      <LandingMotion />
      {children}
      <LandingFooter />
    </HomeLayout>
  );
}
