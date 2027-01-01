import { useEffect, useState } from 'react';

const messages = [
  'Waking the goblins…',
  'Opening the Burrow…',
  'Counting ears…',
  'Locating the missing semicolon…',
  'Feeding the dragons…',
  'Untangling the infrastructure…',
  'Confiscating Necromancer’s cupcakes…',
  'Checking Gerald’s pockets…',
  'Recalibrating the chaos…',
  'Negotiating with the raccoon…',
  'Making coffee for Fringe…',
  'Explaining CSS to Hatchet…',
  'Hiding the newspapers from Guido…',
  'Applying emergency eyeliner…',
  'Checking for gremlins…',
  'Restoring plausible deniability…',
  'Finding out what Chaos did…',
  'Bribing the frontend goblin…',
  'Turning it off and back on again…',
  'Pretending everything is under control…',
];
const rare = [
  'The goblins are unionizing…',
  'Well, this is embarrassing…',
  'Nobody touch anything. It’s working.',
];

function pickMessage(previous?: string) {
  const pool = (Math.random() < 0.01 ? rare : messages).filter((line) => line !== previous);
  return pool[Math.floor(Math.random() * pool.length)];
}

// The startup gates mount in succession. Keep one line across those handoffs.
let currentLine = pickMessage();

export function StartupSplash({
  status = 'Loading Burrow…',
  theme,
}: {
  status?: string;
  theme?: string;
}) {
  const [line, setLine] = useState(currentLine);
  useEffect(() => {
    const timer = window.setInterval(() => {
      currentLine = pickMessage(currentLine);
      setLine(currentLine);
    }, 5000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <main className="startup-splash" data-theme={theme}>
      <span className="sr-only" role="status">
        {status}
      </span>
      <img src="/burrow-splash.webp" width="768" height="512" alt="" />
      <div className="startup-splash-track" aria-hidden="true" />
      <p aria-hidden="true">{line}</p>
    </main>
  );
}
