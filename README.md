# FollowCam

v1.3.1 · LGR

개인용. 처음 열 때 비밀번호를 묻는다. 가볍게 막는 용도라 코드를 읽으면 우회할 수 있다.

영상에서 한 명이나 두 명을 탭하면 그 사람을 따라가도록 잘라서 저장해 주는 웹앱. 모든 처리는 기기 안에서 하고, 영상은 어디로도 전송하지 않는다.

쓸 구간 자르기, 한 명 또는 두 명 따라가기, 둘이 붙으면 확대, 헷갈린 곳 표시와 다시 탭해서 고치기, 9:16 · 4:5 · 1:1 · 16:9 저장.

- 실행: 정적 파일이라 `python3 -m http.server` 로 바로 열린다. 빌드 없음.
- 추적 로직 점검: `node check.mjs`

`vendor/` 에는 [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0, EfficientDet-Lite0 모델 포함)과 [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0)가 들어 있다. 둘 다 수정하지 않은 공식 배포본이고, 라이선스 원문은 `vendor/*.txt` 에 있다.
