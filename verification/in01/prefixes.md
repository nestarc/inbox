# IN01 단계별 대조

입력 SHA-256 `3335b0639daac40d1b9365ca5b93f612e4f86c3d2be7ce8130d4562e222adcfd`

|정책|이력|단계|적용|복구|업무 충돌|보류|거부|위반|첫 위반 경로/단계|
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
|A|20|108|36|0|0|1|1|5|04/4|
|B|20|108|30|0|0|7|1|6|04/4|
|C|20|108|30|5|1|1|1|1|13/8|
|D|20|108|31|4|1|1|1|0|없음|

각 칸은 호출 응답 또는 처리 판정과 결과, 영수증별 토큰/버전과 상태, 업무 누적 확정 수를 차례로 보여 준다. P는 대기, C는 완료, D는 영구 실패다. lost는 응답 유실이며 별도의 ACK 유실은 ack=lost로 표시한다.

## 01 · ACK 유실 뒤 재전달

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=lost O@0/1P 0|accepted O ack=lost O@0/1P 0|accepted O ack=lost O@0/1P 0|accepted O ack=lost O@0/1P 0|
|2 accept M1|duplicate O ack=sent O@0/1P 0|duplicate O ack=sent O@0/1P 0|duplicate O ack=sent O@0/1P 0|duplicate O ack=sent O@0/1P 0|
|3 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|

## 04 · 새 메시지에 같은 내용

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 accept M2|accepted M2 ack=sent O@1/3C,M2@0/1P 1|accepted M2 ack=sent O@1/3C,M2@0/1P 1|accepted M2 ack=sent O@1/3C,M2@0/1P 1|accepted M2 ack=sent O@1/3C,M2@0/1P 1|
|4 run M2|applied result-M2 O@1/3C,M2@1/3C 2|manual M2 O@1/3C,M2@1/3D 1|recovered result-O O@1/3C,M2@1/3C 1|recovered result-O O@1/3C,M2@1/3C 1|

## 05 · 새 메시지에 변경 내용

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 accept M2|accepted M2 ack=sent O@1/3C,M2@0/1P 1|accepted M2 ack=sent O@1/3C,M2@0/1P 1|accepted M2 ack=sent O@1/3C,M2@0/1P 1|accepted M2 ack=sent O@1/3C,M2@0/1P 1|
|4 run M2|applied result-M2 O@1/3C,M2@1/3C 2|manual M2 O@1/3C,M2@1/3D 1|conflict M2 O@1/3C,M2@1/3D 1|conflict M2 O@1/3C,M2@1/3D 1|

## 08 · 실패 복구와 이전 버전 거부

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|failed O O@1/3D 0|failed O O@1/3D 0|failed O O@1/3D 0|failed O O@1/3D 0|
|3 requeue O|requeued O O@1/4P 0|requeued O O@1/4P 0|requeued O O@1/4P 0|requeued O O@1/4P 0|
|4 requeue O|InboxStateConflictError O@1/4P 0|InboxStateConflictError O@1/4P 0|InboxStateConflictError O@1/4P 0|InboxStateConflictError O@1/4P 0|
|5 run O|applied result-O O@2/6C 1|applied result-O O@2/6C 1|applied result-O O@2/6C 1|applied result-O O@2/6C 1|

## 10 · 같은 배송 재생

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 approve R1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|4 replay R1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|
|5 run C1|applied result-C1 O@1/3C,C1@1/3C 2|manual C1 O@1/3C,C1@1/3D 1|recovered result-O O@1/3C,C1@1/3C 1|recovered result-O O@1/3C,C1@1/3C 1|

## 11 · 같은 UUID로 재조회

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 approve R1 G1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|4 replay R1|lost O@1/3C,C1@0/1P 1|lost O@1/3C,C1@0/1P 1|lost O@1/3C,C1@0/1P 1|lost O@1/3C,C1@0/1P 1|
|5 replay R1|duplicate C1 O@1/3C,C1@0/1P 1|duplicate C1 O@1/3C,C1@0/1P 1|duplicate C1 O@1/3C,C1@0/1P 1|duplicate C1 O@1/3C,C1@0/1P 1|
|6 run C1|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|

## 12 · 새 UUID와 같은 G1

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 approve R1 G1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|4 replay R1|lost O@1/3C,C1@0/1P 1|lost O@1/3C,C1@0/1P 1|lost O@1/3C,C1@0/1P 1|lost O@1/3C,C1@0/1P 1|
|5 approve R2 G1|ok O@1/3C,C1@0/1P 1|ok O@1/3C,C1@0/1P 1|ok O@1/3C,C1@0/1P 1|ok O@1/3C,C1@0/1P 1|
|6 replay R2|accepted C2 O@1/3C,C1@0/1P,C2@0/1P 1|accepted C2 O@1/3C,C1@0/1P,C2@0/1P 1|accepted C2 O@1/3C,C1@0/1P,C2@0/1P 1|accepted C2 O@1/3C,C1@0/1P,C2@0/1P 1|
|7 run C1|applied result-C1 O@1/3C,C1@1/3C,C2@0/1P 2|applied result-C1 O@1/3C,C1@1/3C,C2@0/1P 2|applied result-C1 O@1/3C,C1@1/3C,C2@0/1P 2|applied result-C1 O@1/3C,C1@1/3C,C2@0/1P 2|
|8 run C2|applied result-C2 O@1/3C,C1@1/3C,C2@1/3C 3|manual C2 O@1/3C,C1@1/3C,C2@1/3D 2|recovered result-C1 O@1/3C,C1@1/3C,C2@1/3C 2|recovered result-C1 O@1/3C,C1@1/3C,C2@1/3C 2|

## 13 · 별도 승인한 G2

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 approve R1 G1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|4 replay R1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|
|5 run C1|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|
|6 approve R2 G2|ok O@1/3C,C1@1/3C 2|ok O@1/3C,C1@1/3C 2|ok O@1/3C,C1@1/3C 2|ok O@1/3C,C1@1/3C 2|
|7 replay R2|accepted C2 O@1/3C,C1@1/3C,C2@0/1P 2|accepted C2 O@1/3C,C1@1/3C,C2@0/1P 2|accepted C2 O@1/3C,C1@1/3C,C2@0/1P 2|accepted C2 O@1/3C,C1@1/3C,C2@0/1P 2|
|8 run C2|applied result-C2 O@1/3C,C1@1/3C,C2@1/3C 3|manual C2 O@1/3C,C1@1/3C,C2@1/3D 2|recovered result-C1 O@1/3C,C1@1/3C,C2@1/3C 2|applied result-C2 O@1/3C,C1@1/3C,C2@1/3C 3|

## 19 · 권한 재발급과 재승인

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 approve R1 G1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|4 issue|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|5 replay R1|denied O@1/3C 1|denied O@1/3C 1|denied O@1/3C 1|denied O@1/3C 1|
|6 approve R2 G1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|7 replay R2|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|
|8 run C1|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|

## 20 · 근거 복구

|단계|A|B|C|D|
|---|---|---|---|---|
|1 accept M1|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|accepted O ack=sent O@0/1P 0|
|2 run O|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|applied result-O O@1/3C 1|
|3 approve R1 G1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|4 evidence|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|5 replay R1|manual O@1/3C 1|manual O@1/3C 1|manual O@1/3C 1|manual O@1/3C 1|
|6 evidence|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|ok O@1/3C 1|
|7 replay R1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|accepted C1 O@1/3C,C1@0/1P 1|
|8 run C1|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|applied result-C1 O@1/3C,C1@1/3C 2|
