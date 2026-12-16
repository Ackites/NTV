package com.ntv.player;

import static com.ntv.player.TestRunner.check;

import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/** Plain-JDK unit tests for {@link AudioPassthroughProbe} encoding/device mappers and canonical serialization. */
public final class AudioPassthroughProbeTest {
    public static void main(String[] args) throws Exception {
        TestRunner.run(AudioPassthroughProbeTest.class, false);
    }

    public void testPassthroughDeviceTypeClassification() {
        check(AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_HDMI), "HDMI must pass");
        check(AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_HDMI_ARC), "HDMI ARC must pass");
        check(AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_HDMI_EARC), "HDMI eARC must pass");
        check(AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_LINE_DIGITAL), "Optical/coax digital must pass");

        check(!AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER), "Built-in speaker must not pass");
        check(!AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP), "Bluetooth A2DP must not pass");
        check(!AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_WIRED_HEADPHONES), "Wired headphones must not pass");
        check(!AudioPassthroughProbe.isPassthroughDeviceType(AudioDeviceInfo.TYPE_USB_HEADSET), "USB headset must not pass");

        check(AudioPassthroughProbe.isNonPassthroughOverrideDeviceType(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP), "BT A2DP overrides HDMI");
        check(AudioPassthroughProbe.isNonPassthroughOverrideDeviceType(AudioDeviceInfo.TYPE_WIRED_HEADPHONES), "Wired headphones override HDMI");
        check(!AudioPassthroughProbe.isNonPassthroughOverrideDeviceType(AudioDeviceInfo.TYPE_HDMI), "HDMI is not an override");
        check(!AudioPassthroughProbe.isNonPassthroughOverrideDeviceType(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER), "Speaker is not an override");
    }

    public void testMapEncodingCoversAllSupportedFormats() {
        check("ac3".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_AC3)), "AC3");
        check("eac3".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_E_AC3)), "E-AC3");
        check("eac3".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_E_AC3_JOC)), "E-AC3 JOC (Atmos)");
        check("dts".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_DTS)), "DTS");
        check("dts-hd".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_DTS_HD)), "DTS-HD");
        check("dts-hd".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_DTS_HD_MA)), "DTS-HD MA");
        check("dts-hd".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_DTS_UHD_P1)), "DTS:X / UHD P1");
        check("truehd".equals(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_DOLBY_TRUEHD)), "TrueHD");
        check(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_PCM_16BIT) == null, "PCM must map to null");
        check(AudioPassthroughProbe.mapEncoding(AudioFormat.ENCODING_IEC61937) == null, "Raw IEC61937 handled separately");
    }

    public void testResolveCodecsDeduplicatesInCanonicalOrder() {
        int[] shuffled = {
            AudioFormat.ENCODING_DOLBY_TRUEHD,
            AudioFormat.ENCODING_DTS_UHD_P1,
            AudioFormat.ENCODING_PCM_16BIT,
            AudioFormat.ENCODING_E_AC3_JOC,
            AudioFormat.ENCODING_DTS_HD,
            AudioFormat.ENCODING_AC3,
            AudioFormat.ENCODING_E_AC3,
            AudioFormat.ENCODING_DTS,
            AudioFormat.ENCODING_IEC61937,
        };
        List<String> resolved = AudioPassthroughProbe.resolveCodecs(true, shuffled);
        List<String> expected = Arrays.asList("ac3", "eac3", "dts", "dts-hd", "truehd");
        check(expected.equals(resolved), "expected " + expected + ", got " + resolved);
        check("[\"ac3\",\"eac3\",\"dts\",\"dts-hd\",\"truehd\"]".equals(AudioPassthroughProbe.toJsonArray(resolved)),
                "JSON serialization mismatch: " + AudioPassthroughProbe.toJsonArray(resolved));
    }

    public void testResolveCodecsIec61937FallbackOnlyWhenNoPerCodecEntries() {
        List<String> fallback = AudioPassthroughProbe.resolveCodecs(
                true, new int[] {AudioFormat.ENCODING_PCM_16BIT, AudioFormat.ENCODING_IEC61937});
        check(Arrays.asList("ac3", "dts").equals(fallback), "IEC61937-only fallback should be [ac3, dts], got " + fallback);

        // When explicit per-codec entries exist alongside IEC61937, do NOT inject DTS if sink only declared AC-3.
        List<String> explicitOnly = AudioPassthroughProbe.resolveCodecs(
                true, new int[] {AudioFormat.ENCODING_AC3, AudioFormat.ENCODING_IEC61937});
        check(Collections.singletonList("ac3").equals(explicitOnly),
                "Explicit codec + IEC61937 should keep only explicit codecs, got " + explicitOnly);
    }

    public void testResolveCodecsEmptyWithoutPassthroughOutputOrEncodings() {
        int[] all = {AudioFormat.ENCODING_AC3, AudioFormat.ENCODING_E_AC3, AudioFormat.ENCODING_DTS};
        check(AudioPassthroughProbe.resolveCodecs(false, all).isEmpty(), "No HDMI device -> must be empty");
        check(AudioPassthroughProbe.resolveCodecs(false, new int[] {AudioFormat.ENCODING_IEC61937}).isEmpty(),
                "No HDMI device + IEC61937 -> must be empty");
        check(AudioPassthroughProbe.resolveCodecs(true, null).isEmpty(), "Null encodings -> empty");
        check(AudioPassthroughProbe.resolveCodecs(true, new int[0]).isEmpty(), "Empty encodings -> empty");
        check(AudioPassthroughProbe.resolveCodecs(true, new int[] {AudioFormat.ENCODING_PCM_16BIT}).isEmpty(),
                "PCM only -> empty");
        check("[]".equals(AudioPassthroughProbe.toJsonArray(Collections.emptyList())), "Empty JSON array");
    }
}
