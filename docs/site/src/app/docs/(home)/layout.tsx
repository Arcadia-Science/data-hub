import { HomeLayout } from "fumadocs-ui/layouts/home";
import { Geist, Geist_Mono } from "next/font/google";
import { LandingContainer } from "@/components/landing/landing-container";
import { LandingFooter } from "@/components/landing/landing-footer";
import { LandingHeader } from "@/components/landing/landing-header";
import { LandingMotion } from "@/components/landing/landing-motion-start";
import { cn } from "@/lib/cn";
import { baseOptions } from "@/lib/layout.shared";

// The web app's fonts, for the landing page only. Other docs pages use Inter.
const geist = Geist({ subsets: ["latin"] });

// Tailwind's `font-mono` class reads this variable.
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-mono" });

export default function Layout({ children }: LayoutProps<"/docs">) {
  return (
    <HomeLayout
      {...baseOptions()}
      className={cn(geist.className, geistMono.variable)}
      slots={{ container: LandingContainer, header: LandingHeader }}
    >
      <LandingMotion />
      {children}
      <LandingFooter />
    </HomeLayout>
  );
}
