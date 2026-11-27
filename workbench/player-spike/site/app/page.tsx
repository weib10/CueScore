import type { Metadata } from "next";
import { PracticePlayer } from "./PracticePlayer";

export const metadata: Metadata = {
  title: "單簧管練習室",
  description: "Clarinet 3 原譜同步練習播放器",
};

export default function Home() {
  return <PracticePlayer />;
}
