/**
 * Demo content for two sites, written for masterPress (no third-party text). `pnpm seed` turns it into
 * WordPress export files (seed/*.xml) that Tools › Import loads like any other export, so the demo goes
 * through the same importer, redirects and menus as a real migration.
 *
 *   blog.xml      "Balcony Harvest": a small-space growing blog (posts, categories, tags, pages, menu)
 *   business.xml  "Alder & Pine Joinery": a workshop site (service pages, news posts, menu)
 */

export interface SeedTerm {
  slug: string;
  name: string;
  description?: string;
  parent?: string;
}

export interface SeedPost {
  type: 'post' | 'page';
  slug: string;
  title: string;
  /** ISO date (UTC). */
  date: string;
  excerpt?: string;
  html: string;
  categories?: string[];
  tags?: string[];
  parent?: string;
  order?: number;
  sticky?: boolean;
}

export interface SeedMenuItem {
  label?: string;
  /** A page/post slug, a category slug ("category:x") or a URL path ("/"). */
  to: string;
  children?: SeedMenuItem[];
}

export interface SeedSite {
  file: string;
  title: string;
  description: string;
  /** The "old" site address written into the export (used only for redirects of old links). */
  base: string;
  author: { login: string; name: string };
  categories: SeedTerm[];
  tags: SeedTerm[];
  posts: SeedPost[];
  menus: Array<{ slug: string; name: string; items: SeedMenuItem[] }>;
}

const p = (...paras: string[]) => paras.map((t) => `<p>${t}</p>`).join('\n');
const ul = (...items: string[]) => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
const ol = (...items: string[]) => `<ol>${items.map((i) => `<li>${i}</li>`).join('')}</ol>`;
const h2 = (t: string) => `<h2>${t}</h2>`;
const h3 = (t: string) => `<h3>${t}</h3>`;
const quote = (t: string) => `<blockquote><p>${t}</p></blockquote>`;
const table = (head: string[], rows: string[][]) =>
  `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;

// ───────────────────────────────────────── blog ─────────────────────────────────────────

export const blog: SeedSite = {
  file: 'blog.xml',
  title: 'Balcony Harvest',
  description: 'Growing food in small spaces, one container at a time.',
  base: 'https://balcony-harvest.example',
  author: { login: 'mira', name: 'Mira Okafor' },
  categories: [
    { slug: 'getting-started', name: 'Getting started', description: 'First steps for new growers.' },
    { slug: 'vegetables', name: 'Vegetables', description: 'Crops that earn their space.' },
    { slug: 'herbs', name: 'Herbs', description: 'Small pots, big flavour.' },
    { slug: 'soil-and-water', name: 'Soil and water', description: 'What happens below the surface.' },
    { slug: 'seasonal', name: 'Seasonal notes', description: 'What to do, month by month.' },
  ],
  tags: [
    { slug: 'containers', name: 'containers' },
    { slug: 'shade', name: 'shade' },
    { slug: 'seeds', name: 'seeds' },
    { slug: 'compost', name: 'compost' },
    { slug: 'pests', name: 'pests' },
    { slug: 'budget', name: 'budget' },
  ],
  posts: [
    {
      type: 'post',
      slug: 'start-with-five-pots',
      title: 'Start with five pots, not fifty',
      date: '2026-03-02T08:00:00Z',
      categories: ['getting-started'],
      tags: ['containers', 'budget'],
      sticky: true,
      excerpt:
        'The fastest way to give up on balcony growing is to start too big. Here is a plan for five pots.',
      html: [
        p(
          'Every spring someone shows me a balcony crammed with forty seedlings, and every July I get the message: everything is wilting and I do not know where to start. The problem is rarely the plants. It is the watering, the feeding and the attention that forty pots demand.',
          'So my advice for a first season is boring and it works: start with five pots. Learn what your balcony does to them, then add more next year.',
        ),
        h2('The five'),
        ol(
          '<strong>Cut-and-come-again lettuce</strong> in a wide, shallow trough. You will harvest within a month.',
          '<strong>A cherry tomato</strong> in the biggest pot you can carry, at least 20 litres.',
          '<strong>Mint</strong> on its own, because it will take over anything it shares with.',
          '<strong>Climbing beans</strong> against the railing, for height and for a crop that keeps coming.',
          '<strong>Nasturtiums</strong>, for colour, edible flowers and to lure aphids away from everything else.',
        ),
        h2('Why these work together'),
        p(
          'They cover the three things a beginner needs to see: something fast (lettuce), something that rewards patience (tomato) and something almost impossible to kill (mint). The beans and nasturtiums make the space feel like a garden instead of a row of experiments.',
        ),
        quote('A small space that is watered every day beats a big one that is watered when you remember.'),
        h2('What to buy'),
        ul(
          'Five containers with drainage holes. Buckets with holes drilled in them are fine.',
          'A bag of peat-free multipurpose compost, about 50 litres.',
          'A watering can with a rose, so you do not wash the compost out of the pots.',
          'Seeds for lettuce, beans and nasturtiums; a tomato and a mint plant from a nursery.',
        ),
        p('That is it. Next week: how to tell how much sun your balcony really gets.'),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'how-much-sun-does-your-balcony-get',
      title: 'How much sun does your balcony really get?',
      date: '2026-03-09T08:00:00Z',
      categories: ['getting-started'],
      tags: ['shade'],
      excerpt: 'A cheap afternoon experiment that tells you what will grow, before you buy a single plant.',
      html: [
        p(
          'Seed packets say "full sun" as if everyone knows what it means. For a balcony it means six or more hours of direct sun on the spot where the pot will stand, not on the wall above it and not on the neighbour’s side.',
        ),
        h2('The sticky-note survey'),
        p(
          'Pick a clear day. Put a sticky note on the floor where each pot will go. Every hour, from the first sun to the last, write on each note whether it is in sun or in shade. By evening you have a map that no app can give you.',
        ),
        table(
          ['Hours of direct sun', 'What grows well'],
          [
            ['6 or more', 'Tomatoes, peppers, beans, courgettes, most herbs'],
            ['4 to 6', 'Lettuce, chard, peas, strawberries, parsley, mint'],
            ['2 to 4', 'Salad leaves, rocket, chives, spring onions'],
            ['Under 2', 'Ferns and patience; try a different corner'],
          ],
        ),
        h2('Seasons move the shade'),
        p(
          'Repeat the survey in early summer. The sun climbs higher and the railing shadow that covered half your floor in March may be gone by June, or the balcony above may now shade you all afternoon.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'cherry-tomatoes-in-a-bucket',
      title: 'Cherry tomatoes in a bucket',
      date: '2026-04-06T08:00:00Z',
      categories: ['vegetables'],
      tags: ['containers', 'budget'],
      excerpt: 'One plant, one bucket, a summer of tomatoes. The details that make the difference.',
      html: [
        p(
          'A cherry tomato is the plant most likely to make a new grower feel like a real gardener. It is also the plant most often killed by a pot that is too small.',
        ),
        h2('Size matters'),
        p(
          'Twenty litres is the minimum, thirty is better. A small pot dries out in hours on a hot afternoon, and a tomato that dries out while its fruit is forming gets blossom end rot: dark, leathery patches on the bottom of the fruit.',
        ),
        h2('Planting'),
        ol(
          'Drill six holes in the bottom of the bucket and stand it on two bricks so it drains.',
          'Fill with compost to a hand’s width below the rim.',
          'Plant deep: bury the stem up to the first leaves. It will root along the buried stem.',
          'Push in a cane now, before the roots spread, and tie the stem loosely as it grows.',
        ),
        h2('Feeding and watering'),
        p(
          'Water at the base, in the morning, until water runs out of the bottom. Once the first flowers open, feed weekly with a liquid tomato feed. Pinch out the side shoots that grow in the angle between leaf and stem, unless your variety is a bush type.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'beans-up-the-railing',
      title: 'Beans up the railing',
      date: '2026-04-20T08:00:00Z',
      categories: ['vegetables'],
      tags: ['seeds'],
      excerpt: 'Climbing beans turn a bare railing into a green wall that feeds you until autumn.',
      html: [
        p(
          'Climbing beans use the one resource every balcony has in surplus: height. Sow them in a long trough at the foot of the railing and they will cover it in a few weeks.',
        ),
        h2('Sowing'),
        p(
          'Wait until nights stay above ten degrees. Sow two beans every fifteen centimetres, five centimetres deep, and keep the stronger seedling of each pair. Run strings or netting from the trough to the top rail.',
        ),
        h2('Picking'),
        p(
          'Pick every two days once pods appear, while they are still slim. A plant left with old pods on it decides its job is done and stops flowering.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'herbs-that-forgive-you',
      title: 'Herbs that forgive you',
      date: '2026-05-04T08:00:00Z',
      categories: ['herbs'],
      tags: ['containers', 'shade'],
      excerpt: 'Some herbs need care. These ones survive a forgotten weekend and come back stronger.',
      html: [
        p('If you travel, or simply forget, grow herbs that tolerate it.'),
        ul(
          '<strong>Rosemary</strong> prefers being too dry to being too wet.',
          '<strong>Thyme</strong> is happiest in poor, gritty compost.',
          '<strong>Chives</strong> regrow from the base after being cut to the ground.',
          '<strong>Mint</strong> will forgive almost anything except sharing a pot.',
          '<strong>Oregano</strong> spreads politely and flowers for the bees.',
        ),
        h2('The ones to avoid at first'),
        p(
          'Basil sulks in cold nights and rots in wet compost; coriander bolts to seed at the first hot week. Both are worth growing, just not as a first project.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'basil-without-the-sulk',
      title: 'Basil without the sulk',
      date: '2026-05-18T08:00:00Z',
      categories: ['herbs'],
      tags: ['seeds'],
      excerpt:
        'Basil has a reputation for being difficult. It only needs warmth and the right kind of picking.',
      html: [
        p(
          'Basil wants warmth at its roots and water at its base, never on its leaves in the evening. Grow it in a terracotta pot in the sunniest corner and water in the morning.',
        ),
        h2('Pick from the top'),
        p(
          'Pinch off the top pair of leaves just above a pair of side shoots. The plant branches, gets bushier and keeps producing leaves instead of flowers. Picking the big leaves at the bottom does the opposite.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'compost-for-containers',
      title: 'Compost for containers is not garden soil',
      date: '2026-02-16T08:00:00Z',
      categories: ['soil-and-water'],
      tags: ['compost', 'containers'],
      excerpt: 'Why a bag of garden soil turns into a brick in a pot, and what to use instead.',
      html: [
        p(
          'Garden soil works in the ground because worms, roots and weather keep it open. In a pot nothing does that job, so it compacts, drains badly and starves the roots of air.',
        ),
        h2('What to use'),
        p(
          'Use a peat-free multipurpose compost for most plants, and add a quarter of grit or perlite for herbs that like it dry. Each spring, scrape off the top few centimetres and replace them with fresh compost, or empty the pot and start again for hungry crops like tomatoes.',
        ),
        h3('Do not throw old compost away'),
        p(
          'Spent compost still has structure. Mix it with fresh compost for salads, or spread it as a mulch on top of other pots.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'watering-before-you-leave',
      title: 'Watering before you leave for a week',
      date: '2026-07-06T08:00:00Z',
      categories: ['soil-and-water'],
      tags: ['containers', 'budget'],
      excerpt: 'Four tricks that keep pots alive while you are away, without buying an irrigation kit.',
      html: [
        ol(
          'Group all pots together in the shadiest corner. They shade each other and lose less water.',
          'Stand them in trays with a centimetre of water. Not for longer than a week, or the roots rot.',
          'Push an upturned, pierced water bottle into the biggest pots.',
          'Mulch the surface with spent compost or straw to slow evaporation.',
        ),
        p('And ask a neighbour. Offer them the tomatoes.'),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'aphids-without-sprays',
      title: 'Aphids without sprays',
      date: '2026-06-08T08:00:00Z',
      categories: ['vegetables'],
      tags: ['pests'],
      excerpt: 'A few aphids are a meal for something else. A lot of aphids need a firm hand, not a spray.',
      html: [
        p(
          'Aphids arrive on balconies as soon as the weather warms. A few are normal and feed ladybird larvae and hoverflies. Act when they cluster on growing tips.',
        ),
        ul(
          'Squash small colonies between finger and thumb.',
          'Knock larger ones off with a jet of water from a spray bottle.',
          'Grow nasturtiums nearby: aphids often prefer them.',
          'Do not over-feed: soft, fast growth is exactly what aphids like.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'march-on-the-balcony',
      title: 'March on the balcony',
      date: '2026-03-01T07:00:00Z',
      categories: ['seasonal'],
      tags: ['seeds'],
      excerpt: 'Clean pots, fresh compost and the first sowings indoors.',
      html: [
        p(
          'March is for preparation. Not much grows outside yet, but everything you do now pays back in May.',
        ),
        ul(
          'Scrub last year’s pots with hot soapy water.',
          'Sow tomatoes and basil indoors on a warm windowsill.',
          'Sow salad leaves and peas outside under a cloche.',
          'Repeat the sun survey from February.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'september-on-the-balcony',
      title: 'September on the balcony',
      date: '2026-09-01T07:00:00Z',
      categories: ['seasonal'],
      tags: ['seeds', 'compost'],
      excerpt: 'The last harvests, saving seeds, and planting for winter salads.',
      html: [
        p('September is the busiest month of the balcony year, and the most rewarding.'),
        ul(
          'Pick green tomatoes before the first cold night; they ripen on a windowsill.',
          'Let a few beans dry on the plant and keep them for next year’s sowing.',
          'Sow winter salads: lamb’s lettuce, land cress, winter purslane.',
          'Empty spent pots onto a sheet and keep the compost for mulch.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'strawberries-in-a-hanging-basket',
      title: 'Strawberries in a hanging basket',
      date: '2026-05-25T08:00:00Z',
      categories: ['vegetables'],
      tags: ['containers', 'pests'],
      excerpt: 'Hanging baskets keep strawberries off the floor, away from slugs and in the sun.',
      html: [
        p(
          'Strawberries are perfect for baskets: the fruit hangs over the edge, stays clean and is out of reach of slugs. Three plants fill a thirty-centimetre basket.',
        ),
        p(
          'Baskets dry out fast. Water every day in summer and feed weekly with a tomato feed once flowers appear. Replace the plants every three years.',
        ),
      ].join('\n'),
    },
    {
      type: 'page',
      slug: 'about',
      title: 'About',
      date: '2026-01-10T09:00:00Z',
      order: 1,
      html: [
        p(
          'Balcony Harvest is written by Mira from a fourth-floor balcony that gets five hours of sun on a good day. Everything here has been grown, killed and grown again in that space.',
          'The aim is simple: to show that a few containers can feed you something fresh most weeks of the year, without a garden and without much money.',
        ),
        h2('What you will find here'),
        ul(
          '<a href="/category/getting-started">Getting started</a>: the basics, in order.',
          '<a href="/category/seasonal">Seasonal notes</a>: what to do each month.',
          'Plant guides for vegetables and herbs that suit containers.',
        ),
      ].join('\n'),
    },
    {
      type: 'page',
      slug: 'start-here',
      title: 'Start here',
      date: '2026-01-10T09:30:00Z',
      order: 2,
      html: [
        p('New to growing in containers? Read these in order.'),
        ol(
          '<a href="/start-with-five-pots">Start with five pots, not fifty</a>',
          '<a href="/how-much-sun-does-your-balcony-get">How much sun does your balcony really get?</a>',
          '<a href="/compost-for-containers">Compost for containers is not garden soil</a>',
          '<a href="/herbs-that-forgive-you">Herbs that forgive you</a>',
        ),
      ].join('\n'),
    },
    {
      type: 'page',
      slug: 'planting-calendar',
      title: 'Planting calendar',
      date: '2026-01-12T09:00:00Z',
      parent: 'start-here',
      order: 1,
      html: [
        p('A rough guide for a temperate climate. Shift it a few weeks for colder or warmer places.'),
        table(
          ['Crop', 'Sow', 'Harvest'],
          [
            ['Salad leaves', 'March to September', 'April to November'],
            ['Cherry tomatoes', 'March, indoors', 'July to October'],
            ['Climbing beans', 'May', 'July to September'],
            ['Basil', 'April, indoors', 'June to September'],
            ['Winter salads', 'August to September', 'October to March'],
          ],
        ),
      ].join('\n'),
    },
  ],
  menus: [
    {
      slug: 'main',
      name: 'Main',
      items: [
        { label: 'Home', to: '/' },
        { to: 'start-here', children: [{ to: 'planting-calendar' }] },
        { to: 'category:vegetables' },
        { to: 'category:herbs' },
        { to: 'about' },
      ],
    },
  ],
};

// ───────────────────────────────────────── business ─────────────────────────────────────────

export const business: SeedSite = {
  file: 'business.xml',
  title: 'Alder & Pine Joinery',
  description: 'Made-to-measure furniture and fitted joinery from a small workshop.',
  base: 'https://alder-and-pine.example',
  author: { login: 'sam', name: 'Sam Lindqvist' },
  categories: [
    { slug: 'news', name: 'News', description: 'What is happening in the workshop.' },
    { slug: 'projects', name: 'Projects', description: 'Recent commissions.' },
    { slug: 'care', name: 'Care guides', description: 'Keeping wood furniture at its best.' },
  ],
  tags: [
    { slug: 'oak', name: 'oak' },
    { slug: 'walnut', name: 'walnut' },
    { slug: 'finishes', name: 'finishes' },
  ],
  posts: [
    {
      type: 'page',
      slug: 'services',
      title: 'Services',
      date: '2026-01-05T09:00:00Z',
      order: 1,
      excerpt: 'Fitted storage, freestanding furniture and repairs, designed and made in our workshop.',
      html: [
        p(
          'Everything we make starts with a visit: we measure, listen and sketch, then send a drawing and a fixed price within a week.',
        ),
        h2('Fitted storage'),
        p(
          'Alcove cupboards, wardrobes and shelving made to fit walls that are never quite straight. Painted or in solid timber.',
        ),
        h2('Freestanding furniture'),
        p('Dining tables, benches, desks and bookcases in oak, ash and walnut, finished with hardwax oil.'),
        h2('Repairs and restoration'),
        p('Loose joints, broken legs and tired finishes. We repair what is worth keeping.'),
      ].join('\n'),
    },
    {
      type: 'page',
      slug: 'fitted-storage',
      title: 'Fitted storage',
      date: '2026-01-05T09:10:00Z',
      parent: 'services',
      order: 1,
      html: [
        p(
          'Fitted joinery makes awkward spaces useful: the alcoves either side of a chimney breast, the space under the stairs, the slope of an attic ceiling.',
        ),
        h2('How it works'),
        ol(
          'A home visit to measure and discuss how the space will be used.',
          'Drawings and a fixed quote within a week.',
          'Making in the workshop, usually three to five weeks.',
          'Fitting on site, typically one or two days per room.',
        ),
      ].join('\n'),
    },
    {
      type: 'page',
      slug: 'furniture',
      title: 'Furniture',
      date: '2026-01-05T09:20:00Z',
      parent: 'services',
      order: 2,
      html: p(
        'Tables, benches and cabinets designed for the room they will live in. Each piece is signed and dated underneath.',
        'We work mostly in European oak and ash from managed forests, and in walnut for smaller pieces.',
      ),
    },
    {
      type: 'page',
      slug: 'about',
      title: 'About the workshop',
      date: '2026-01-04T09:00:00Z',
      order: 2,
      html: [
        p(
          'Alder &amp; Pine is a two-person workshop. We design and make every piece ourselves, from the first sketch to the final coat of oil.',
          'We started in a garage with a borrowed bench and now share a converted railway arch with a bike mechanic and a bakery.',
        ),
        quote('Good joinery should be the part of a room nobody notices, until they open the door.'),
      ].join('\n'),
    },
    {
      type: 'page',
      slug: 'pricing',
      title: 'Pricing',
      date: '2026-01-06T09:00:00Z',
      order: 3,
      html: [
        p('Every piece is quoted individually. These ranges give an idea before we visit.'),
        table(
          ['Work', 'Typical price', 'Lead time'],
          [
            ['Alcove cupboards (pair)', 'from 2,400', '4 to 6 weeks'],
            ['Built-in wardrobe', 'from 3,800', '5 to 7 weeks'],
            ['Oak dining table', 'from 1,900', '6 weeks'],
            ['Repair visit', 'from 120', 'within 2 weeks'],
          ],
        ),
        p(
          'Prices include design, making, delivery and fitting. A deposit of 30% confirms your place in the queue.',
        ),
      ].join('\n'),
    },
    {
      type: 'page',
      slug: 'contact',
      title: 'Contact',
      date: '2026-01-06T09:30:00Z',
      order: 4,
      html: p(
        'The workshop is open to visitors on Saturday mornings. At other times, please call or email to arrange a visit.',
        'Email: hello@alder-and-pine.example<br>Phone: +44 20 7946 0000',
      ),
    },
    {
      type: 'post',
      slug: 'walnut-desk-for-a-small-study',
      title: 'A walnut desk for a small study',
      date: '2026-04-14T10:00:00Z',
      categories: ['projects'],
      tags: ['walnut'],
      excerpt: 'A narrow desk with a hidden cable channel, made to fit under a sloping attic ceiling.',
      html: p(
        'The brief: a desk for a study under the eaves, with room for two screens and nowhere for cables to show. We made it from a single walnut board, with a channel routed into the back edge and a lift-out lid.',
        'The legs taper to follow the line of the roof, so the desk sits close to the wall without catching the ceiling.',
      ),
    },
    {
      type: 'post',
      slug: 'oak-alcove-cupboards',
      title: 'Oak alcove cupboards in a Victorian terrace',
      date: '2026-03-10T10:00:00Z',
      categories: ['projects'],
      tags: ['oak'],
      excerpt: 'Two cupboards with shelves above, scribed to walls that were six centimetres out of square.',
      html: p(
        'Old houses have character, and very few right angles. These cupboards are scribed to the walls on site so there are no gaps to fill, and the shelves above are fixed on hidden steel pins.',
      ),
    },
    {
      type: 'post',
      slug: 'caring-for-an-oiled-table',
      title: 'Caring for an oiled table',
      date: '2026-02-20T10:00:00Z',
      categories: ['care'],
      tags: ['oak', 'finishes'],
      excerpt: 'Oiled wood is easy to live with. Once a year it needs ten minutes of attention.',
      html: [
        p('Hardwax oil soaks into the wood rather than sitting on top, so marks can be repaired locally.'),
        ul(
          'Wipe spills with a damp cloth; avoid sprays with silicone.',
          'Use mats under hot dishes.',
          'Once a year, clean with a mild soap and apply a thin coat of maintenance oil.',
          'Rings and light scratches can be rubbed out with fine abrasive pad and a little oil.',
        ),
      ].join('\n'),
    },
    {
      type: 'post',
      slug: 'workshop-open-day',
      title: 'Workshop open day in June',
      date: '2026-05-02T10:00:00Z',
      categories: ['news'],
      excerpt: 'Come and see how a table is made, from rough board to finished top.',
      html: p(
        'On the first Saturday in June we open the workshop from ten until four. There will be demonstrations of hand-cut joints every hour, offcuts for anyone who wants them and coffee from the bakery next door.',
      ),
    },
  ],
  menus: [
    {
      slug: 'main',
      name: 'Main',
      items: [
        { label: 'Home', to: '/' },
        { to: 'services', children: [{ to: 'fitted-storage' }, { to: 'furniture' }] },
        { to: 'pricing' },
        { to: 'category:projects', label: 'Projects' },
        { to: 'about', label: 'About' },
        { to: 'contact' },
      ],
    },
  ],
};

export const SITES = [blog, business];
