import type { ComponentProps, ReactNode } from 'react';
import { ChatComposer } from './ChatComposer';
import { ChatTranscript } from './ChatTranscript';
import { TranscriptSurface } from './TranscriptSurface';
import { useComposerHistory } from './useComposerHistory';

type Composer = ComponentProps<typeof ChatComposer>;
type ChatViewProps = {
  scope: string;
  history: string[];
  beforeComposer?: ReactNode;
  composer: Omit<Composer, 'commandsEnabled' | 'projectContextEnabled' | 'onKeyDown'>;
} & (
  | { mode: 'direct'; transcript: ComponentProps<typeof ChatTranscript> }
  | {
      mode: 'group';
      labelledBy: string;
      beforeTranscript: ReactNode;
      onMentionKeyDown: Composer['onKeyDown'];
      transcript: ComponentProps<typeof TranscriptSurface>;
    }
);

// Session commands and input intents address a single run. Rooms target participants instead.
const capabilities = {
  direct: { sessionCommands: true, singleRun: true },
  group: { sessionCommands: false, singleRun: false },
};
export function ChatView(props: ChatViewProps) {
  return <Conversation key={props.mode === 'group' ? props.scope : undefined} {...props} />;
}
function Conversation(props: ChatViewProps) {
  const { composer, mode } = props;
  const features = capabilities[mode];
  const history = useComposerHistory(composer.draft, props.history, composer.setDraft);
  const Root = mode === 'group' ? 'section' : 'div';
  return (
    <Root
      className={mode === 'group' ? 'chat-view group-transcript' : 'chat-view'}
      aria-labelledby={props.mode === 'group' ? props.labelledBy : undefined}
    >
      {props.mode === 'group' && props.beforeTranscript}
      {props.mode === 'group' ? (
        <TranscriptSurface {...props.transcript} />
      ) : (
        <ChatTranscript key={props.scope} {...props.transcript} />
      )}
      {props.beforeComposer}
      <ChatComposer
        {...composer}
        commandsEnabled={features.sessionCommands}
        projectContextEnabled={mode === 'direct' || Boolean(composer.onProjectChange)}
        showIntent={features.singleRun && composer.showIntent}
        steeringActive={features.singleRun && composer.steeringActive}
        onResumeQueue={features.singleRun ? composer.onResumeQueue : undefined}
        onCancel={features.singleRun ? composer.onCancel : undefined}
        setDraft={history.setDraft}
        onKeyDown={(event) => {
          if (props.mode === 'group') props.onMentionKeyDown?.(event);
          if (!event.defaultPrevented) history.onKeyDown(event);
        }}
      />
    </Root>
  );
}
