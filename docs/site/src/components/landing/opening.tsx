import { ButtonLink } from "./layout-parts";
import { RunPage } from "./run-page";
import { Scene } from "./scene";

export function Opening() {
  return (
    <>
      <section className="flex flex-col items-center gap-6 px-6 pt-16 text-center">
        <h1 className="max-w-[1000px] text-balance font-medium text-[clamp(44px,6.4vw,92px)] leading-[0.98] tracking-[-0.055em]">
          Get your data off the instrument PC
        </h1>
        <p className="max-w-[700px] text-balance text-[19px] text-fd-muted-foreground leading-normal">
          Data Hub uploads each file your lab instruments save and groups them
          into runs. Find any run in the browser, from a script, or through an
          AI assistant.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <ButtonLink arrow href="/docs/set-up-an-instrument" variant="primary">
            Set up an instrument
          </ButtonLink>
          <ButtonLink href="/docs/overview" variant="outline">
            Browse the docs
          </ButtonLink>
        </div>
      </section>
      <Scene
        className="relative mt-10 h-[940px] overflow-clip"
        description="A run page in Data Hub: who ran the plate, how it was measured, its two files, a plate map colored by absorbance, and a comment from a teammate."
      >
        <div className="absolute inset-x-[6%] top-11 -bottom-40 rotate-[2.6deg] rounded-[36px] bg-landing-amber" />
        <div className="absolute inset-x-[5.5%] top-13 -bottom-40 rotate-[-2.2deg] rounded-[36px] bg-landing-magenta" />
        <div className="absolute inset-x-[5%] top-19 -bottom-10 overflow-hidden rounded-[36px] bg-landing-indigo">
          {/* The run page keeps its size and is scaled to the window, with
              `tan(atan2())` to divide one length by another. From 700 px down
              it stays at 56% and the card crops it to the plate. */}
          <div className="absolute top-22 left-1/2 -ml-[560px] h-[720px] w-[1120px] origin-[50%_40%] translate-x-[30px] scale-[0.56] [--landing-width:100vw] min-[701px]:translate-x-0 min-[701px]:scale-[min(1,tan(atan2(var(--landing-width)-40px,1190px)))]">
            <RunPage />
          </div>
        </div>
      </Scene>
    </>
  );
}
