#pragma once

#include "CoreMinimal.h"
#include "Subsystems/GameInstanceSubsystem.h"
#include "Containers/Ticker.h"
#include "ZSPingProbe.generated.h"

class FSocket;
class FInternetAddr;

/**
 * Tiny UDP echo used by parties to measure the ping between every pair of members: the
 * party leader only knows its own ping to each of them, but the host should be whoever
 * gives the WHOLE party the best connection.
 *
 * Every member listens on a port just above the game port (7787+) and answers probes.
 * A member nobody can reach this way most likely cannot accept a game connection either
 * (no port forward / strict NAT), so the election never makes them host.
 */
UCLASS()
class UZSPingProbe : public UGameInstanceSubsystem
{
	GENERATED_BODY()

public:
	virtual void Deinitialize() override;

	/** Opens the listen socket if needed. Returns the bound port, 0 if none was free. */
	int32 Start();
	void Stop();
	int32 GetPort() const { return Port; }

	/** Sends a burst of probes to each "ip:port"; answers arrive over the next second or so. */
	void ProbeTargets(const TArray<FString>& InTargets);

	/** Best round trip to the target in ms, or -1 if it never answered. */
	float GetResult(const FString& Target) const;

	static constexpr int32 BasePort = 7787;
	static constexpr int32 PortRange = 10;
	static constexpr int32 ProbesPerTarget = 6;
	static constexpr double ProbeInterval = 0.15;

	/** "1.2.3.4" from whatever the net driver gave us (strips ports, brackets, v4-mapped v6). */
	static FString CleanIp(const FString& Address);

private:
	bool TickProbe(float DeltaTime);
	void SendProbe(int32 Index);

	struct FTarget
	{
		FString Address;
		TSharedPtr<FInternetAddr> Addr;
		uint32 Nonce = 0;
		int32 Sent = 0;
		double NextSend = 0.0;
		float BestMs = -1.f;
	};

	FSocket* Socket = nullptr;
	int32 Port = 0;
	TArray<FTarget> Targets;
	FTSTicker::FDelegateHandle TickHandle;
};
