import type { Metadata } from 'next';
import { createMetadata } from '@/lib/metadata';
import { ASSETS_URL, IAF_PROFILE_URL, LEGACY_URL, SOCIAL_LINKS } from '@/lib/constants';
import { Redacted } from '@/components/redacted';
import { TEXT_LINK } from '@/lib/styles';

export const metadata: Metadata = createMetadata({
  title: 'Sidequests',
  description: "Crazy things I've done.",
  path: '/sidequests',
});

export const revalidate = false;

const DUBLIEU_IMAGE = `${ASSETS_URL}/i/crazy/dublieu-mun-ranking.webp`;
const BEFORE_PHOTOS =
  'https://drive.google.com/drive/folders/1hIA09EQo1_rO6OPlQ1VsJ_8Ms6PDBAzn?usp=sharing';
const POETRY = 'https://drive.google.com/drive/folders/1-IfQiDQ0nrXMA8aKFT5eKJDQrcUA-ftx';
const PC_BUILD = 'https://pcpartpicker.com/user/vkworkofficial/saved/#view=wWrbwP';
const BALATRO = 'https://store.steampowered.com/app/2379780/Balatro/';
const CGPA_IMAGE = `${ASSETS_URL}/i/sidequests/cgpa-sem2.webp`;
const RAGEBAIT_POST = SOCIAL_LINKS.x
  ? `${SOCIAL_LINKS.x}/status/2069843036297945598?s=20`
  : null;
const INSTAGRAM = SOCIAL_LINKS.instagram;
const YOUTUBE = SOCIAL_LINKS.youtube;

// The locked lines, sealed by scripts/redact.mjs (docs/ops.md, "Redacted lines").
const SEALED = {
  grade9:
    'r1.BLZKd4gy9lvPoWEnEaQO3Ee5u7vM3oJ08c9XwIpKLSuHN_s5xpACDSI3hZwLAWR8Kzqj9Vh1X118zLd9lJcQ-wA.JLzhX9UFm2QSMlbO.UcbOoVpmhPlgF8DlaEVF3bHTG9oczexKylTrEAHl4ZxIjYfcAxV3bFkpMMc-zxBUaAEn3a021pJyaR9ArqZuRCpRZHsKk7pfh3pzldC6jCrD6ERHuHdwxAcXU7WAHlxW5vo6P6oG_xEE9tltAfg',
  grade10:
    'r1.BA0aYIUvsQtQqgebpnEbKkKLyZUhbH-ou_vHwmkNraN6g-bLQkPGoy5E1H3DBDDLcvCYpqLNVd2p_HVY_w5nGsk.wnmZeT0oYsohCdgx.tQLoS1XvVADIhhruX-0SIgdkSBgnK0yWdJuBxkpW6P41Z6pn6g-Qkh8IaJt9fgO2LiyHuqMO4xXJulNHvLe29-qSeJe9b5QTb9wyv2AMnfi9jBc0ok-k_9kM4XFooN0N0BjdxbTN41o8w54lvlE',
  interns:
    'r1.BK-6Uaj4ueGaQfs5e4GrdcxwMcyS8rggnGUQScs78VIa_oTk8y1PCXEn0ilxK300VNKy1hbbWJ2O03F7xb5E9Bo.00DgMwDIg7kV6qSF.8iFSNFw-GFrcffComUHGZNLbJxDFHt6kvUzducztHSlbR5A',
  passport:
    'r1.BDKY1qNQ13djV3JsrnZIDvSMxN_tRazl6HTq63LAzZ3RxLiijYsdfuJLeuhnAUT-SBZkd-ce07rT1b4nSsKL07Q.9-uZjPeLTMq49l8v.qrN0HGrZMy3M1-dQqOPTF9DdLX8TIq5ruCK0wNevydV3djA6J0iihmz_4jtLW4gDyUoLs2CFWpnZ7DVL_IjMJPT0-QXi9bCTZHwXddJDPOki24Kt3IVS4WW9qKzBD8RXE8Sasyl7v7GnsZUv21faEo0',
  birthday:
    'r1.BAdcY49rIviW5L11KzrQlpBc1YiO3BPF5A7vQDlNtlzhAWt005FvniI0puNh0IAAQiF1fJIe-bKe_wPmExF0I4g.jaQ_FUoJ10dTgIoq.Wa1zwhS7bOjry-TLgkxWffbAWK_yiZwBmGbOP91yvmfMQd7ojQDWIaPqwM6iSvtNIzHf0CVtv3ir9pHXgOWaAqcNPQx96PtvwzB3snPy5vuLkMTfhpnjoq_O',
};

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={TEXT_LINK}>
      {children}
    </a>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h2 className="font-medium text-gray-800 dark:text-zinc-200 mb-3">{title}</h2>
      <ul className="list-disc pl-5 space-y-2 text-gray-800 dark:text-zinc-300 leading-relaxed">
        {children}
      </ul>
    </div>
  );
}

export default function CrazyPage() {
  return (
    <div>
      <h1 className="font-medium text-2xl mb-10 tracking-tight">Sidequests</h1>

      <div className="space-y-8">
        <Section title="In 8th grade (2020):">
          <li>
            Spent 6 months researching parts to assemble{' '}
            <ExternalLink href={PC_BUILD}>my first computer</ExternalLink> (not that
            crazy, I know), in the end literally started crying out of indecision over AMD
            (Ryzen 3600) or Intel, lol
          </li>
          <li>
            Got the chance to partner with India&apos;s biggest law firm for my Online IP
            Marketplace bs startup
          </li>
        </Section>

        <Section title="In 9th grade (2021):">
          <li>
            Lost ~30 KGs weight in 2 months by starving myself (completely), rigorous
            sports, literally have -ve Vitamin D levels (trust me, lol). This was{' '}
            <ExternalLink href={BEFORE_PHOTOS}>me before</ExternalLink>
          </li>
          <li>
            <Redacted line={SEALED.grade9} />
          </li>
          <li>Became madly obsessed with chess, got 1800 ELO in Blitz</li>
        </Section>

        <Section title="In 10th grade (2022):">
          <li>
            <Redacted line={SEALED.grade10} />
          </li>
          <li>
            Published <ExternalLink href={POETRY}>poetry</ExternalLink> in international
            magazines, getting ~150k eyeballs + published hardcopy
          </li>
          <li>
            Got a <ExternalLink href={IAF_PROFILE_URL}>ton of attention</ExternalLink> for
            my shit &ldquo;social venture&rdquo; lol
          </li>
        </Section>

        <Section title="In 11th grade (2023):">
          <li>
            Started Dublieu, became the{' '}
            <ExternalLink href={DUBLIEU_IMAGE}>
              biggest platform for MUNs in India
            </ExternalLink>
          </li>
          <li>
            Got cancelled over fake screenshots from someone cause we parted ways
            professionally lol
          </li>
          <li>
            Managed a team of ~150 concurrent interns, and ~1100 interns over the course
            of the company
          </li>
          <li>
            <Redacted line={SEALED.interns} />
          </li>
          <li>Almost got sued by IIM Indore, and Amity Noida</li>
        </Section>

        <Section title="In 12th grade (2024):">
          <li>
            Got an investment offer of $200k from the biggest Consumer VC fund in India
          </li>
          <li>Got cancelled again, this time for sorta valid reasons, lol</li>
        </Section>

        <Section title="In Freshman Year (2025):">
          <li>Studied for CUET &amp; got an AIR of &lt;400, got into Hindu College</li>
          <li>
            Made{' '}
            {INSTAGRAM ? (
              <ExternalLink href={INSTAGRAM}>content on IG</ExternalLink>
            ) : (
              'content on IG'
            )}{' '}
            for a month, got &gt;20k followers, made $1500 per reel (coaching companies
            pay like crazy lol)
          </li>
          <li>Only wore black color clothes since 3 years, like legit, no kidding</li>
          <li>
            0.1% <ExternalLink href={BALATRO}>Balatro</ExternalLink> Player Globally (by
            high score)
          </li>
          <li>
            Was a linkedin influencer for a while, consistently got 100k views per day for
            2 months (made DU-related content)
          </li>
          <li>
            Made a very <ExternalLink href={LEGACY_URL}>emo blog</ExternalLink> (yes, I
            had an <em>even more</em> emo blog)
          </li>
          <li>
            Published some dumb{' '}
            {YOUTUBE ? (
              <ExternalLink href={YOUTUBE}>YouTube videos</ExternalLink>
            ) : (
              'YouTube videos'
            )}
          </li>
        </Section>

        <Section title="In Sophomore Year (2026):">
          <li>Exit process for Dublieu (mainquest)</li>
          <li>Led growth at a HF0 company</li>
          <li>
            <Redacted line={SEALED.passport} />
          </li>
          <li>Was backed by an a16z scout for a project, got 2 term sheets for $500k</li>
          <li>
            {RAGEBAIT_POST ? (
              <ExternalLink href={RAGEBAIT_POST}>Ragebaited</ExternalLink>
            ) : (
              'Ragebaited'
            )}{' '}
            Bangalore TT + went viral on IG too
          </li>
          <li>Burnt $20k in Anthropic credits in one day lol</li>
          <li>
            <ExternalLink href={CGPA_IMAGE}>My CGPA was 1.23</ExternalLink> lol
          </li>
          <li>Earned $50k in two weeks in August (ifykyk)</li>
          <li>
            <Redacted line={SEALED.birthday} />
          </li>
          <li>
            Made &gt;$500k in profits from a traditional business (non-startup), ran with
            2 friends for ~3 months
          </li>
        </Section>
      </div>
    </div>
  );
}
