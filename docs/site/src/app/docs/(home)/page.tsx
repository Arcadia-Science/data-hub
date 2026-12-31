import type { Metadata } from "next";
import { AiAssistant } from "@/components/landing/ai-assistant";
import { ApiScripts } from "@/components/landing/api-scripts";
import { FileSorting } from "@/components/landing/file-sorting";
import { Guides } from "@/components/landing/guides";
import { OpenSource } from "@/components/landing/open-source";
import { Opening } from "@/components/landing/opening";
import { Setup } from "@/components/landing/setup";
import { ThreeWays } from "@/components/landing/three-ways";
import { WebApp } from "@/components/landing/web-app";
import { appHeadline, appName } from "@/lib/shared";

export const metadata: Metadata = {
  title: { absolute: `${appName}: ${appHeadline}` },
};

export default function HomePage() {
  return (
    <main>
      <Opening />
      <FileSorting />
      <Setup />
      <ThreeWays />
      <WebApp />
      <AiAssistant />
      <ApiScripts />
      <OpenSource />
      <Guides />
    </main>
  );
}
