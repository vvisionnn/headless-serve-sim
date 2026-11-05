import { Bot, Terminal } from "lucide-react";
import { Row, Section } from "../ui/group";

/**
 * A real iPhone or iPad streams and takes touch, keys and buttons here like a
 * simulator; its device settings, apps, location and clipboard are driven
 * from the command line and the agent tools instead of these panels.
 */
export function PhysicalDeviceNote() {
  return (
    <Section title="Real device" footer="Streaming and input work here as on a simulator.">
      <Row
        label="Agent tools"
        detail="headless-serve-sim mcp — screenshots, elements, apps, settings, location, clipboard, crash logs."
        icon={<Bot />}
      />
      <Row
        label="Command line"
        detail="headless-serve-sim tap · button · type · rotate — with -d and the device's name or UDID."
        icon={<Terminal />}
      />
    </Section>
  );
}
