// What "looking further afield" brings back in the demo, for the lean
// health & mind + push back on me. Every piece is real: titles, outlets and
// links come from the Views ready examples (src/viewsdemo/examples/*.json),
// whose links were opened and checked by hand. Excerpts are short summaries.
const base = { domain: 'health & mind', moveType: 'complicate', slot: 'complicate', found_by: 'search', engagementModeled: false, scored_by: 'demo', perspectiveAttributes: null, engagement: { votes: 0, comments: 0 } };
const day = Date.parse('2026-11-29T11:30:00Z');
const piece = (id, title, source, url, excerpt, minutes, density) => ({
  ...base, id: `further-${id}`, title, source, url, excerpt, timestamp: day, minutes, length_by: 'page',
  scores: { bridging: 0.74, engagement: 40, density }, why: 'pushes back — in health & mind',
});

export const FURTHER = [
  piece('uci', 'Stop blaming the phone', 'UC Irvine School of Social Ecology', 'https://socialecology.uci.edu/news/stop-blaming-phone',
    'A psychologist argues the evidence that phones cause teen distress is weaker than the headlines.', 7, 0.45),
  piece('man', 'Time spent on gaming and social media not to blame for teen mental health issues', 'The University of Manchester', 'https://www.manchester.ac.uk/about/news/time-spent-on-gaming-and-social-media/',
    'A large study of young people finds screen time does not predict later mental health problems.', 5, 0.5),
  piece('nas', 'Social Media Has Both Positive and Negative Impacts on Children and Adolescents', 'U.S. Surgeon General, via NCBI Bookshelf', 'https://www.ncbi.nlm.nih.gov/books/NBK594763/',
    'The advisory’s own evidence section, which finds benefits as well as harms.', 24, 0.72),
  piece('mel', 'Australia’s under-16 social media ban won’t change the reality of growing up online', 'Pursuit, University of Melbourne', 'https://pursuit.unimelb.edu.au/articles/australias-under-16-social-media-ban-wont-change-the-reality-of-growing-up-online',
    'Researchers on why a ban leaves the harder questions about growing up online where they were.', 9, 0.4),
  piece('kff', 'Do We Want to Outsource U.S. Vaccine Policy to Denmark?', 'KFF', 'https://www.kff.org/quick-take/do-we-want-to-outsource-u-s-vaccine-policy-to-denmark/',
    'Why a schedule that works for one country may not carry over to another.', 6, 0.55),
];
