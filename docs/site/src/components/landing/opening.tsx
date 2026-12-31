import { ButtonLink } from "./layout-parts";
import { RunPage } from "./run-page";
import { Scene } from "./scene";

export function Opening() {
  return (
    <>
      <section className="flex flex-col items-center gap-6 px-5 pt-16 text-center min-[601px]:px-8">
        <h1 className="max-w-[1000px] text-balance font-medium text-[clamp(44px,6.4vw,92px)] leading-[0.98] tracking-[-0.055em]">
          Every run from every instrument, in one place
        </h1>
        <p className="max-w-[700px] text-balance text-[19px] text-fd-muted-foreground leading-normal">
          Data Hub is a self-hosted platform that uploads data from lab
          instrument PCs to the cloud, so anyone in your lab can get to it from
          their browser or their agent.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <ButtonLink arrow href="/docs/self-hosting" variant="primary">
            Deploy Data Hub
          </ButtonLink>
          <ButtonLink href="/docs/overview" variant="outline">
            Browse the docs
          </ButtonLink>
        </div>
      </section>
      {/* With motion, the blue card grows to fill the window. */}
      <Scene
        className="landing-play-[2000ms] relative mt-10 h-[940px] moving:h-[calc(100svh+2*var(--fill-room))] overflow-clip moving:overflow-visible [--play-ease:cubic-bezier(0.35,0,0.15,1)]"
        data-header-color="var(--color-landing-indigo)"
        data-plays="0.7"
        data-scroll="approach"
        description="A run page in Data Hub: who ran the plate, how it was measured, its two files, a plate map colored by absorbance, and three comments from the team."
      >
        <div
          className="absolute inset-0"
          data-scroll="cards"
          suppressHydrationWarning
        >
          <div className="absolute inset-x-[6%] top-11 -bottom-40 moving:rotate-[calc(2.6deg*(1-var(--cards,1)))] rotate-[2.6deg] rounded-[36px] bg-landing-amber" />
          <div className="absolute inset-x-[5.5%] top-13 -bottom-40 moving:rotate-[calc(-2.2deg*(1-var(--cards,1)))] rotate-[-2.2deg] rounded-[36px] bg-landing-magenta" />
          <div className="landing-front-card absolute inset-x-[5%] top-19 -bottom-10 overflow-hidden rounded-[36px] bg-landing-indigo">
            <div className="landing-front-card-content absolute inset-0">
              {/* The run page keeps its size and is scaled to the window, with
                  `tan(atan2())` to divide one length by another. From 700 px
                  down it stays at 56% and the card crops it to the plate. */}
              <div className="landing-run-page absolute top-22 left-1/2 -ml-[560px] h-[720px] w-[1120px] origin-[50%_40%] translate-x-[30px] scale-[0.56] [--landing-width:100vw] min-[701px]:translate-x-0 min-[701px]:scale-[min(1,tan(atan2(var(--landing-width)-40px,1190px)))]">
                <RunPage />
              </div>
            </div>
          </div>
        </div>
      </Scene>
    </>
  );
}
