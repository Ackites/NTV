import { mount, signal, View } from "nsh";
import { Button, createFeedback, Feedback } from "./index";

function FeedbackHarness() {
  const feedback = createFeedback();
  const busy = signal(false);
  return (
    <View class="flex-1 bg-background p-4 gap-4">
      <View class="flex-row gap-3">
        <Button label="Test" icon="check" busyLabel="Testing" busy={busy()} onPress={() => busy.set(true)} />
        <Button label="Finish" onPress={() => busy.set(false)} />
      </View>
      <Button label="First" onPress={() => feedback.show("Saved")} />
      <Button label="Next" onPress={() => feedback.show("Updated")} />
      <Feedback state={feedback} />
    </View>
  );
}

mount(FeedbackHarness);
