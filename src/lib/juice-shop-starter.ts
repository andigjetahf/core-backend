import type { Prisma } from '@prisma/client';

export interface JuiceShopStarterChallengeSpec {
  slug: string;
  name: string;
  description: string;
  category: string;
  difficulty: 'Easy';
  points: number;
  runtimeType: 'DOCKER';
  proxmoxNode: 'AUTO';
  connectionType: 'HTTP';
  dockerImage: string;
  internalPort: number;
  cpuCores: number;
  ramMB: number;
  diskGB: number;
  verificationType: 'AUTO_CHECK';
  autoCheckType: 'HTTP_API';
  autoCheckConfig: Prisma.InputJsonValue;
}

const DEFAULT_JUICE_IMAGE = 'bkimminich/juice-shop:v16.0.0';

function makeJuiceChallenge(params: {
  slug: string;
  name: string;
  category: string;
  description: string;
  juiceShopChallengeKey: string;
  points?: number;
}): JuiceShopStarterChallengeSpec {
  return {
    slug: params.slug,
    name: params.name,
    description: params.description,
    category: params.category,
    difficulty: 'Easy',
    points: params.points ?? 100,
    runtimeType: 'DOCKER',
    proxmoxNode: 'AUTO',
    connectionType: 'HTTP',
    dockerImage: DEFAULT_JUICE_IMAGE,
    internalPort: 3000,
    cpuCores: 1,
    ramMB: 1024,
    diskGB: 8,
    verificationType: 'AUTO_CHECK',
    autoCheckType: 'HTTP_API',
    autoCheckConfig: {
      path: '/api/Challenges',
      method: 'GET',
      expectedStatus: 200,
      juiceShopMode: true,
      juiceShopMinSolved: 1,
      juiceShopChallengeKey: params.juiceShopChallengeKey,
    },
  };
}

export const JUICE_SHOP_STARTER_CHALLENGES: JuiceShopStarterChallengeSpec[] = [
  makeJuiceChallenge({
    slug: 'juice-01-score-board',
    name: '1. Score Board',
    category: 'Miscellaneous',
    juiceShopChallengeKey: 'scoreBoardChallenge',
    description:
      'Gjeni faqen e fshehur të tabelës së pikëve (/score-board) duke inspektuar kodin burimor të faqes ose skedarët JavaScript (main.js) me DevTools të shfletuesit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-02-dom-xss',
    name: '2. DOM XSS',
    category: 'XSS',
    juiceShopChallengeKey: 'localXssChallenge',
    description:
      'Kryeni një sulm Cross-Site Scripting (DOM-based) përmes fushës së kërkimit në krye të faqes (p.sh. duke përdorur një tag <iframe src="javascript:alert(\'xss\')">).',
  }),
  makeJuiceChallenge({
    slug: 'juice-03-bonus-payload',
    name: '3. Bonus Payload',
    category: 'XSS',
    juiceShopChallengeKey: 'xssBonusChallenge',
    description:
      'Përdorni të njëjtën fushë kërkimi (DOM XSS) në krye të faqes për të injektuar luajtësin muzikor të SoundCloud-it me këtë payload: <iframe width="100%" height="166" scrolling="no" frameborder="no" allow="autoplay" src="https://w.soundcloud.com/player/?url=https%3A//api.soundcloud.com/tracks/771984076&color=%23ff5500&auto_play=true&hide_related=false&show_comments=true&show_user=true&show_reposts=false&show_teaser=true"></iframe>',
  }),
  makeJuiceChallenge({
    slug: 'juice-04-privacy-policy',
    name: '4. Privacy Policy',
    category: 'Miscellaneous',
    juiceShopChallengeKey: 'privacyPolicyChallenge',
    description:
      'Lexoni politikën e privatësisë së dyqanit: duhet të regjistroheni, të hyni në llogari dhe të hapni faqen e privatësisë (Privacy Policy) nga menuja e përdoruesit.',
  }),
  makeJuiceChallenge({
    slug: 'juice-05-error-handling',
    name: '5. Error Handling',
    category: 'Security Misconfiguration',
    juiceShopChallengeKey: 'errorHandlingChallenge',
    description:
      'Provokoni një gabim në server që nuk trajtohet siç duhet, duke bërë që aplikacioni të shfaqë një stack trace të plotë (p.sh. duke dërguar një apostrof \' te fusha e hyrjes/login).',
  }),
  makeJuiceChallenge({
    slug: 'juice-06-confidential-document',
    name: '6. Confidential Document',
    category: 'Sensitive Data Exposure',
    juiceShopChallengeKey: 'confidentialDocumentChallenge',
    description:
      'Gjeni dhe aksesoni një dokument konfidencial të kompanisë brenda direktorisë publike /ftp të faqes.',
  }),
  makeJuiceChallenge({
    slug: 'juice-07-zero-stars',
    name: '7. Zero Stars',
    category: 'Improper Input Validation',
    juiceShopChallengeKey: 'zeroStarsChallenge',
    description:
      'Jepni një vlerësim (feedback) me 0 yje te faqja Customer Feedback, duke anashkaluar kufizimin e ndërfaqes (p.sh. përmes DevTools ose Burp Suite).',
  }),
  makeJuiceChallenge({
    slug: 'juice-08-repetitive-registration',
    name: '8. Repetitive Registration',
    category: 'Improper Input Validation',
    juiceShopChallengeKey: 'repetitiveRegistrationChallenge',
    description:
      'Regjistroni një përdorues të ri duke anashkaluar kontrollin që fjalëkalimi dhe përsëritja e tij të jenë të njëjta (duke manipuluar kërkesën HTTP).',
  }),
  makeJuiceChallenge({
    slug: 'juice-09-outdated-allowlist',
    name: '9. Outdated Allowlist',
    category: 'Unvalidated Redirects',
    juiceShopChallengeKey: 'redirectCryptoCurrencyChallenge',
    description:
      'Ridrejtoni veten në një faqe të jashtme duke shfrytëzuar një URL të vjetër kriptomonedhash që lejohet ende nga sistemi i ridrejtimit (/redirect?to=...).',
  }),
  makeJuiceChallenge({
    slug: 'juice-10-bully-chatbot',
    name: '10. Bully Chatbot',
    category: 'Miscellaneous',
    juiceShopChallengeKey: 'bullyChatbotChallenge',
    description:
      'Merrni një kod kuponi falas nga chatbot-i i faqes (Support Chat) duke i kërkuar me këmbëngulje derisa ai të dorëzohet.',
  }),
];
