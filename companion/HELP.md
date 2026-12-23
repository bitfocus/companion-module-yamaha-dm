## Yamaha Digital Mixer Module (DM/TF)

### Control Yamaha DM3, DM5, DM7, and TF Series mixers with Bitfocus Companion.

Enabling dev mode adds additional logging and lets you add or modify action and feedback descriptions.

Some choice lists are learned from mixer responses. For example, EQ and compressor types may become available after selecting the relevant options on the mixer while the module is connected.

### DM5 and DM7 meters

Level and peak-hold feedbacks use the weighted dBFS scale. Silence returns `-inf` and clipping returns `CLIP`. Other readings are numbers. Gain reduction keeps its existing conversion.

### RIVAGE (experimental)

Enable Dev Mode and save the settings. Select the discovered RIVAGE mixer or enter its StageMix IP manually. Enable **Request Unicast Metering** and allow incoming UDP on port 50272. Meter feedbacks appear under **[Meter]** for inputs, mixes, matrices, stereo and DCAs. Editor mode has no live meter stream.

The pick point numbers follow the StageMix requests. Level feedbacks use the DM7 weighted scale provisionally, pending verification with active audio. Reduction feedbacks return raw bytes (0–255). Peak hold is unavailable. The module requests only points in use and renews them every eight seconds.

Contact me for specific instructions on how to help!

https://discourse.checkcheckonetwo.com
