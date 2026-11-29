// Sample content for the demo video. Every piece is real: titles, sources and
// links come from the Views ready examples (src/viewsdemo/examples/*.json),
// whose links were each opened and checked by hand, or are Wikipedia articles.

export const LIVE = {
  question: 'How worried should I be about my kids and their phones?',
  restated: 'Is it the phone itself, or what it crowds out, that I should watch for?',
  reading: {
    domain: 'psychology',
    questionType: 'practical',
    mode: 'question',
    register: 'personal',
    presuppositions: [
      'That the phone itself is what does the harm',
      'That the question is how much to worry, not what to worry about',
    ],
    absent: [
      'What the phone takes the place of: sleep, play, friends in person',
      'What your kids would say they get from it',
    ],
    openingMove: 'Start from what is actually known about harm, then ask what else changed.',
  },
  items: {
    sharpen: {
      field: 'medicine & health', topics: ['screen time', 'teen mental health'],
      title: 'Social Media and Youth Mental Health',
      source: 'U.S. Surgeon General',
      url: 'https://www.hhs.gov/surgeongeneral/priorities/youth-mental-health/social-media',
      mediaType: 'article',
      published: '2024',
      preview: 'The advisory most of the worry starts from: what is known about harm to teens, and what is not known yet.',
      why: 'Meets the worry head-on with the best summary of the evidence, and is honest about its gaps.',
    },
    complicate: {
      field: 'psychology', topics: ['screen time', 'teen mental health'],
      title: 'Are we using screens as a scapegoat for teen mental health?',
      source: 'NPR, TED Radio Hour',
      url: 'https://www.npr.org/transcripts/nx-s1-5871161',
      mediaType: 'podcast',
      published: '2026',
      preview: 'Researchers who think the case against phones is thinner than the alarm, and ask what else changed for teens.',
      why: 'Pushes back on the frame that the phone is the cause, which the question takes for granted.',
    },
    bridge: {
      field: 'society & culture', topics: ['moral panic', 'new media'],
      title: 'Moral panic',
      source: 'Wikipedia',
      url: 'https://en.wikipedia.org/wiki/Moral_panic',
      mediaType: 'reference',
      preview: 'How novels, radio, comics and video games each had their turn as the thing ruining the young.',
      why: 'From sociology, not medicine: a way to tell a real risk from a fear that comes round with every new medium.',
    },
    ground: {
      field: 'politics & law', topics: ['age limits', 'screen time'],
      title: 'Early days, early insights: experiences of social media age restrictions at three months',
      source: 'eSafety Commissioner, Australia',
      url: 'https://www.esafety.gov.au/sites/default/files/2026-08/Early-days-Early-Insights-SMMA-Evaluation-Understanding-experiences-of-social-media-age-restrictions-August2026.pdf',
      mediaType: 'paper',
      published: '2026',
      preview: 'Australia kept under-16s off social media. What families there reported in the first three months.',
      why: 'A real case: one country tried the strictest answer, and here is what happened at home.',
    },
  },
  diff: {
    verdict: 'real',
    verdictWhy: 'This asks something different, not the same thing in new words: the worry moved from the device to what it takes the place of.',
    moves: [
      { label: 'Presupposition abandoned', content: 'You no longer take it that the phone does the harm by itself. You ask what it crowds out.' },
      { label: 'Got more specific', content: 'From “how worried should I be” to one thing you can actually watch for.' },
    ],
  },
};
