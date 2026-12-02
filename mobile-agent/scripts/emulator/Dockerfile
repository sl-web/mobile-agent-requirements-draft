# Android 模拟器运行环境（需要宿主透传 /dev/kvm）
FROM wb-base:24.04

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libpulse0 libx11-6 libxcb1 libxcomposite1 libxcursor1 \
      libxi6 libxtst6 libnss3 libgl1 libasound2t64 libgbm1 libxrandr2 \
      libxdamage1 libxfixes3 libxkbcommon0 libxrender1 libxext6 \
      libpng16-16 libxkbfile1 libxcb-cursor0 libsm6 libice6 libjpeg-turbo8 libxml2 libstdc++6 zlib1g \
      procps file \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt

# SDK 由宿主挂载到 /sdk，AVD 目录挂载到 /avd
ENV ANDROID_SDK_ROOT=/sdk \
    ANDROID_HOME=/sdk \
    ANDROID_AVD_HOME=/avd \
    PATH=/sdk/platform-tools:/sdk/emulator:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

CMD ["/bin/bash"]

COPY run-in-container.sh /run.sh
RUN chmod +x /run.sh
