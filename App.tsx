import { mount, View } from "nsh";
import { UiGallery } from "./pages/UiGallery";

function App() {
  return (
    <View class="flex-1 bg-background">
      <UiGallery />
    </View>
  );
}

mount(App);
